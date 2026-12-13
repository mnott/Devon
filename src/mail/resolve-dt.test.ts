import test from "node:test";
import assert from "node:assert/strict";
import type { JxaExecutor } from "../jxa/executor.js";
import { resolveDtLinks, formatResolve, SEARCH_BATCH, normSubject, messageIdFromUrl, type DtRec } from "./resolve-dt.js";
import { MemStore } from "./test-support.js";
import type { MailRecord } from "./types.js";

const mk = (id: string, subject: string, date: string): MailRecord => ({
  id, db: "3f", dtUuid: "", date, subject, fromAddr: "a@b.c", fromName: "", to: [], cc: [], threadId: "", kind: "person",
});

const searchCalls: string[][] = [];
const exportScripts: string[] = [];
const hits: Record<string, unknown> = {};
let searchErrors: string[] = [];

type FakeRec = Partial<DtRec> & { type?: string; kind?: string };

function fake(dbs: Record<string, FakeRec[]>, failCols: Record<string, string> = {}): JxaExecutor {
  return {
    run(script: string) {
      if (script.includes("/*OP:list-dbs*/")) return { stdout: JSON.stringify(Object.keys(dbs)), stderr: "" };
      if (script.includes("/*OP:resolve-dt-search*/")) {
        const ids = JSON.parse(/var ids = (\[.*\]);/.exec(script)![1]!) as string[];
        searchCalls.push(ids);
        const o: Record<string, unknown> = {};
        for (const i of ids) if (hits[i]) o[i] = hits[i];
        return { stdout: JSON.stringify({ hits: o, errors: searchErrors }), stderr: "" };
      }
      const db = /var dbName = "([^"]+)"/.exec(script)![1]!;
      const all = dbs[db]!;
      exportScripts.push(script);
      const r = all;
      const c = (k: string, v: string[]): string[] => (failCols[k] ? [] : v);
      return {
        stdout: JSON.stringify({
          uuid: r.map((x) => x.uuid ?? ""), type: r.map((x) => x.type ?? "email"), kind: r.map((x) => x.kind ?? ""), name: r.map((x) => x.name ?? ""), url: c("url", r.map((x) => x.url ?? "")),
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

test("export reads whole columns without byRange", async () => {
  exportScripts.length = 0;
  const s = new MemStore();
  await resolveDtLinks(s, fake({ DevonThinkMail: [{ uuid: "A", name: "a" }] }), { execute: false });
  assert.equal(exportScripts.length, 1);
  assert.ok(!exportScripts[0]!.includes("byRange"));
});

test("resolveDtLinks: unmatched rows are resolved by batched url search", async () => {
  searchCalls.length = 0;
  for (const k of Object.keys(hits)) delete hits[k];
  const s = new MemStore();
  const n = SEARCH_BATCH + 2;
  for (let i = 0; i < n; i++) await s.upsertMail(mk(`<sidlong${i}@h>`, `zz${i}`, ""));
  hits["sidlong0@h"] = [{ uuid: "H0", database: "DevonThinkMail", url: "message:%3Csidlong0@h%3E", path: "/p/0.eml", location: "/2026/" }];
  hits[`sidlong${n - 1}@h`] = [{ uuid: "HL", database: "DevonThinkMail", url: `message:%3Csidlong${n - 1}@h%3E`, path: "/p/l.eml", location: "/2026/" }];
  const rep = await resolveDtLinks(s, fake({ DevonThinkMail: [{ uuid: "X", name: "x" }] }), { execute: true });
  assert.deepEqual(searchCalls.map((c) => c.length), [SEARCH_BATCH, 2]);
  assert.ok(!searchCalls[0]!.some((i) => i.includes("<")));
  assert.deepEqual([rep.resolved, rep.unresolved, rep.searched, rep.searchHits, rep.byHow], [2, n - 2, n, 2, { "url-search": 2 }]);
  assert.equal(s.links.get("<sidlong0@h>")!.dtUuid, "H0");
  assert.equal(s.links.get(`<sidlong${n - 1}@h>`)!.dtPath, "/p/l.eml");
  assert.equal(s.links.has("<sidlong1@h>"), false);
  assert.ok(formatResolve(rep).some((l) => l.includes(`${n} rows searched, 2 found`)));
});

test("resolveDtLinks: url search accepts only the exact Message-ID among reply hits; short local parts skipped; F&W == FuW", async () => {
  searchCalls.length = 0;
  for (const k of Object.keys(hits)) delete hits[k];
  const id = "2353551A-8DD4-4076-BF88-FAF6DECC3B40@mnott.de";
  const reply = (u: string) => `mailto:mnott@mnott.de?subject=Re:%20x&in-reply-to=%3Cother-reply-id%40mnott.de%3E&references=%3C${id.replace("@", "%40")}%3E` + u;
  hits[id] = [
    { uuid: "EDB883E2", database: "DevonThinkMail", url: reply(""), path: "", location: "" },
    { uuid: "D8135BF5", database: "DevonThinkMail", url: "mailto:mnott@mnott.de?subject=Re:%20Vorschlag%3A%20Mail%20an%20F%26W&in-reply-to=%3C" + id.replace("@", "%40") + "%3E", path: "/p/d.eml", location: "/2026/" },
    { uuid: "4194B0BF", database: "DevonThinkMail", url: reply("&x=1"), path: "", location: "" },
  ] as unknown[];
  const s = new MemStore();
  await s.upsertMail(mk(`<${id}>`, "Vorschlag: Mail an F&W wegen Übertragung", "2026-11-11T00:00:00Z"));
  await s.upsertMail(mk("<a@h>", "zzz", ""));
  const rep = await resolveDtLinks(s, fake({ DevonThinkMail: [{ uuid: "X", name: "x" }] }), { execute: true });
  assert.equal(rep.searched, 1);
  assert.deepEqual(searchCalls.flat(), [id]);
  assert.equal(s.links.get(`<${id}>`)!.dtUuid, "D8135BF5");
  assert.equal(normSubject("Mail an F&W"), normSubject("Mail an FuW"));
});

test("resolveDtLinks: a failing column is reported per database", async () => {
  const s = new MemStore();
  const rep = await resolveDtLinks(s, fake({ DevonThinkMail: [{ uuid: "A", name: "a", url: "message:%3Ca@h%3E" }] }, { url: "Apple event timed out" }), { execute: false });
  assert.deepEqual(rep.columnErrors, { DevonThinkMail: { url: "Apple event timed out" } });
  assert.ok(formatResolve(rep).includes("column url failed for DevonThinkMail: Apple event timed out"));
});

test("zipDt keeps unknown-type records that pass the email predicate", async () => {
  const { zipDt } = await import("./resolve-dt.js");
  const recs = zipDt("DevonThinkMail", {
    uuid: ["A", "B", "C", "D", "E"],
    type: ["unknown", "unknown", "unknown", "document", "unknown"],
    kind: ["Email Message", "", "", "Email Message", ""],
    url: ["", "mailto:a@b.c", "message:%3Cx@y%3E", "", ""],
    name: ["a", "b", "c", "d", "e"],
  });
  assert.deepEqual(recs.map((r) => r.uuid), ["A", "B", "C", "D"]);
});

test("zipDt keeps missing-type records (column failed)", async () => {
  const { zipDt } = await import("./resolve-dt.js");
  const recs = zipDt("DevonThinkMail", { uuid: ["A"], name: ["a"] });
  assert.equal(recs.length, 1);
});

test("dtSearchScript embeds the shared email predicate and kind column", async () => {
  const { dtSearchScript, dtExportScript } = await import("./resolve-dt.js");
  const s = dtSearchScript(["a@b.c"], ["DevonThinkMail"]);
  assert.ok(s.includes("function isEmail(t, k, u)"));
  assert.ok(s.includes("rec.kind()"));
  assert.ok(!s.includes('t !== "email"'));
  assert.ok(s.includes("sel[j].root()"));
  const e = dtExportScript("DevonThinkMail");
  assert.ok(e.includes('col("kind"'));
});

test("resolveDtLinks: url search errors are reported, not swallowed", async () => {
  searchCalls.length = 0;
  for (const k of Object.keys(hits)) delete hits[k];
  searchErrors = ["Invalid argument in"];
  const s = new MemStore();
  await s.upsertMail(mk("<sidlong0@h>", "zz", ""));
  const rep = await resolveDtLinks(s, fake({ DevonThinkMail: [{ uuid: "X", name: "x" }] }), { execute: false });
  assert.deepEqual(rep.searchErrors, ["Invalid argument in"]);
  assert.ok(formatResolve(rep).some((l) => l.includes("url search errors: 1 (first: Invalid argument in)")));
  searchErrors = [];
});

test("resolveDtLinks: unknown-type email records are indexed and matched", async () => {
  const s = new MemStore();
  await s.upsertMail(mk("<D8135BF5-4499-41E3-A972-F81D85E85DF0@mnott.de>", "Vorschlag: Mail an F&W", "2026-11-11T00:00:00Z"));
  const ex = fake({
    DevonThinkMail: [
      { uuid: "D8135BF5-4499-41E3-A972-F81D85E85DF0", type: "unknown", kind: "Email Message", name: "Vorschlag: Mail an F&W", date: "2026-11-11T00:00:00Z", added: "2026-11-11T00:00:00Z", url: "mailto:mnott@mnott.de?subject=Re:%20Vorschlag&in-reply-to=%3CD8135BF5-4499-41E3-A972-F81D85E85DF0%40mnott.de%3E" },
    ],
  });
  const rep = await resolveDtLinks(s, ex, { execute: true });
  assert.equal(rep.resolved, 1);
  assert.equal(s.links.get("<D8135BF5-4499-41E3-A972-F81D85E85DF0@mnott.de>")!.dtUuid, "D8135BF5-4499-41E3-A972-F81D85E85DF0");
});
