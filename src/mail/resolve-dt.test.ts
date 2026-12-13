import test from "node:test";
import assert from "node:assert/strict";
import type { JxaExecutor } from "../jxa/executor.js";
import { resolveDtLinks, formatResolve, DT_CHUNK, normSubject, messageIdFromUrl, type DtRec } from "./resolve-dt.js";
import { MemStore } from "./test-support.js";
import type { MailRecord } from "./types.js";

const mk = (id: string, subject: string, date: string): MailRecord => ({
  id, db: "3f", dtUuid: "", date, subject, fromAddr: "a@b.c", fromName: "", to: [], cc: [], threadId: "", kind: "person",
});

function fake(dbs: Record<string, Partial<DtRec>[]>, failCols: Record<string, string> = {}): JxaExecutor {
  return {
    run(script: string) {
      if (script.includes("/*OP:list-dbs*/")) return { stdout: JSON.stringify(Object.keys(dbs)), stderr: "" };
      const db = /var dbName = "([^"]+)"/.exec(script)![1]!;
      const all = dbs[db]!;
      if (script.includes("/*OP:resolve-dt-count*/")) return { stdout: String(all.length), stderr: "" };
      const [s, e] = /var s = (\d+), e = (\d+);/.exec(script)!.slice(1).map(Number) as [number, number];
      const r = all.slice(s, e);
      const c = (k: string, v: string[]): string[] => (failCols[k] ? [] : v);
      return {
        stdout: JSON.stringify({
          uuid: r.map((x) => x.uuid ?? ""), type: r.map(() => "email"), name: r.map((x) => x.name ?? ""), url: c("url", r.map((x) => x.url ?? "")),
          date: r.map((x) => x.date ?? ""), added: r.map((x) => x.added ?? ""), path: r.map((x) => x.path ?? ""), location: r.map((x) => x.location ?? ""),
          errors: failCols,
        }), stderr: "",
      };
    },
  };
}

test("normSubject: prefixes, colon vs dash, dots", () => {
  assert.equal(normSubject("AW: Re - Meeting  Zusammenfassung."), "meeting zusammenfassung");
  assert.equal(normSubject("Sunday Only: Bis zu 30 %"), normSubject("Sunday Only - Bis zu 30 %"));
});

test("resolveDtLinks: bracketed uuid, colon vs dash + added 4 days later, AW:/Re -, dry-run vs execute", async () => {
  const s = new MemStore();
  await s.upsertMail(mk("0.0.F.6B7@mta.emsmtp.us", "irrelevant", "2026-10-01T00:00:00Z"));
  await s.upsertMail(mk("0.0.15.DB6@mta.emsmtp.us", "Sunday Only: Bis zu 30 % auf Boggi Milano", "2026-10-18T06:30:45Z"));
  await s.upsertMail(mk("000c01dd@gmx.de", "AW: Meeting Zusammenfassung und Prozess-Skizze", "2026-10-13T08:00:00Z"));
  await s.upsertMail(mk("nomatch@x.y", "Nothing here", "2026-10-13T08:00:00Z"));
  const ex = fake({
    Inbox: [{ uuid: "WRONG", name: "Meeting Zusammenfassung und Prozess-Skizze", date: "2026-10-13T09:00:00Z", added: "2026-10-13T09:00:00Z" }],
    DevonThinkMail: [
      { uuid: "<0.0.F.6B7@mta.emsmtp.us>", name: "x", path: "/p/1.eml", location: "/2026/" },
      { uuid: "A00EA9D9", name: "Sunday Only - Bis zu 30 % auf Boggi Milano", date: "2026-10-18T06:30:45Z", added: "2026-10-22T10:00:00Z", location: "/2026/2026 - Q4/", path: "/p/2.eml" },
      { uuid: "FAR", name: "Re - Meeting Zusammenfassung und Prozess-Skizze", date: "2026-08-01T00:00:00Z", added: "2026-08-01T00:00:00Z" },
      { uuid: "NEAR", name: "Re - Meeting Zusammenfassung und Prozess-Skizze", date: "2026-10-13T08:30:00Z", added: "2026-10-13T08:30:00Z", location: "/2026/" },
    ],
  });
  const dry = await resolveDtLinks(s, ex, { execute: false, now: () => new Date("2026-12-13T00:00:00Z") });
  assert.deepEqual([dry.candidates, dry.resolved, dry.unresolved, dry.byHow], [4, 3, 1, { uuid: 1, name: 2 }]);
  assert.equal(s.links.size, 0);
  const rep = await resolveDtLinks(s, ex, { execute: true, now: () => new Date("2026-12-13T00:00:00Z") });
  assert.equal(rep.resolved, 3);
  assert.equal(s.links.get("0.0.F.6B7@mta.emsmtp.us")!.dtUuid, "<0.0.F.6B7@mta.emsmtp.us>");
  const sun = s.links.get("0.0.15.DB6@mta.emsmtp.us")!;
  assert.deepEqual([sun.db, sun.dtUuid, sun.dtDatabase, sun.dtLocation, sun.dtPath], ["DevonThinkMail", "A00EA9D9", "DevonThinkMail", "/2026/2026 - Q4/", "/p/2.eml"]);
  assert.equal(s.links.get("000c01dd@gmx.de")!.dtUuid, "NEAR");
  assert.equal(s.mails.get("0.0.15.DB6@mta.emsmtp.us")!.db, "DevonThinkMail");
  assert.equal((await resolveDtLinks(s, ex, { execute: true })).candidates, 1); // idempotent: only the miss remains
});

test("resolveDtLinks: Message-ID from record URL beats names", async () => {
  const s = new MemStore();
  await s.upsertMail(mk("abc@host", "whatever", ""));
  const ex = fake({ DevonThinkMail: [{ uuid: "RANDOM", name: "other", url: "message:%3Cabc@host%3E" }] });
  const rep = await resolveDtLinks(s, ex, { execute: true });
  assert.deepEqual(rep.byHow, { url: 1 });
});

test("messageIdFromUrl: mailto in-reply-to is the record's id, references ignored", () => {
  assert.equal(messageIdFromUrl("mailto:rightmover@rightmove.co.uk?subject=Re:%20Hi&in-reply-to=%3C4F.F2.54525.5E5B1EA6%40i-08f9d1b5c9910d8f8.mta3vrest.sd.prd.sparkpost%3E"), "4F.F2.54525.5E5B1EA6@i-08f9d1b5c9910d8f8.mta3vrest.sd.prd.sparkpost");
  assert.equal(messageIdFromUrl("mailto:a@b.de?subject=Re:%20x&in-reply-to=%3C176D25D1-AAAA%40mnott.de%3E&references=%3Cold1%40x%3E%0A%09%3Cold2%40x%3E"), "176D25D1-AAAA@mnott.de");
  assert.equal(messageIdFromUrl("mailto:a@b.de?references=%3Cold1%40x%3E"), "");
  assert.equal(messageIdFromUrl("message:%3Cabc%40x.de%3E"), "abc@x.de");
  assert.equal(messageIdFromUrl("<plain@x.de>"), "plain@x.de");
});

test("resolveDtLinks: chunked export concatenates columns across chunks", async () => {
  const s = new MemStore();
  const n = DT_CHUNK * 2 + 3;
  const recs = Array.from({ length: n }, (_, i) => ({ uuid: `U${i}`, name: `n${i}`, url: `message:%3Cm${i}@h%3E` }));
  await s.upsertMail(mk(`m${n - 1}@h`, "x", ""));
  await s.upsertMail(mk(`m${DT_CHUNK}@h`, "x", ""));
  const rep = await resolveDtLinks(s, fake({ DevonThinkMail: recs }), { execute: true });
  assert.equal(rep.urlByDb.DevonThinkMail, n);
  assert.equal(rep.msgidByDb.DevonThinkMail, n);
  assert.equal(s.links.get(`m${n - 1}@h`)!.dtUuid, `U${n - 1}`);
  assert.equal(s.links.get(`m${DT_CHUNK}@h`)!.dtUuid, `U${DT_CHUNK}`);
});

test("resolveDtLinks: a failing column is reported per database", async () => {
  const s = new MemStore();
  const rep = await resolveDtLinks(s, fake({ DevonThinkMail: [{ uuid: "A", name: "a", url: "message:%3Ca@h%3E" }] }, { url: "Apple event timed out" }), { execute: false });
  assert.deepEqual(rep.columnErrors, { DevonThinkMail: { url: "Apple event timed out" } });
  assert.ok(formatResolve(rep).includes("column url failed for DevonThinkMail: Apple event timed out"));
});
