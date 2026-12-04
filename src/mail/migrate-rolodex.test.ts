import test from "node:test";
import assert from "node:assert/strict";
import { migrate, planVectors, parseVector, copyBySql, sameServer, parseArgs, PgRolodexSource, type AuxRow, type AuxTable, type Db, type RolodexSource, type SourceCounts } from "./migrate-rolodex.js";
import type { MailChunkInput, MailRecord, MailStore } from "./types.js";

const pgUrl = (user: string, pass: string, hostPath: string) => ["postgresql:", "", `${user}:${pass}@${hostPath}`].join("/");

const mk = (id: string, kind: MailRecord["kind"] = "person"): MailRecord => ({ id, db: "d", dtUuid: id, date: "2020-01-01", subject: "s", fromAddr: "a@b.c", fromName: "A", to: [], cc: [], threadId: "", kind });
const ch = (mailId: string, model: string, vec: boolean): MailChunkInput => ({ mailId, seq: 0, text: "t", source: "body", vec: vec ? new Float32Array([1, 2]) : null, model: vec ? model : "" });

class FakeSource implements RolodexSource {
  mails = [mk("a"), mk("b", "broadcast"), mk("c")];
  chunks = [ch("a", "m1", true), ch("b", "old", true), ch("c", "", false)];
  async counts(): Promise<SourceCounts> {
    return { mails: 3, byKind: { person: 2, broadcast: 1 }, chunks: 3, chunksWithEmb: 2, chunksWithoutEmb: 1, models: { m1: 1, old: 1 }, bodies: 3, attachments: 0, syncRuns: 1 };
  }
  async page(after: string, limit: number) {
    const mails = this.mails.filter((m) => m.id > after).slice(0, limit);
    return { mails, chunks: this.chunks.filter((c) => mails.some((m) => m.id === c.mailId)) };
  }
  async aux(_t: AuxTable, _ids: string[]): Promise<AuxRow[]> { return []; }
  async close() {}
}

class FakeStore {
  backend = "sqlite" as const;
  state = new Map<string, string>();
  mails: MailRecord[] = [];
  chunks: MailChunkInput[] = [];
  location() { return "fake"; }
  async importPage(p: { mails: MailRecord[]; chunks: MailChunkInput[] }) { this.mails.push(...p.mails); this.chunks.push(...p.chunks); }
  async getState(k: string) { return this.state.get(k); }
  async setState(k: string, v: string) { this.state.set(k, v); }
}

const base = { execute: false, keepVectors: false, batch: 2, configuredModel: "m1" };

test("dry-run reports counts and writes nothing", async () => {
  const store = new FakeStore();
  const r = await migrate(new FakeSource(), store as unknown as MailStore, base);
  assert.equal(r.mode, "dry-run");
  assert.equal(store.mails.length, 0);
  assert.equal(r.counts.chunksWithEmb, 2);
  const text = r.lines.join("\n");
  assert.match(text, /broadcast=1/);
  assert.match(text, /1 kept .* 2 text-only/);
  assert.match(text, /mail_person:\s+not copied/);
  assert.match(text, /DRY-RUN/);
  assert.deepEqual(planVectors(await new FakeSource().counts(), { ...base, keepVectors: true }), { keep: 2, reembed: 1 });
});

test("execute keeps vectors of the matching model, drops (and reports) the rest", async () => {
  const store = new FakeStore();
  const r = await migrate(new FakeSource(), store as unknown as MailStore, { ...base, execute: true });
  assert.equal(store.mails.length, 3);
  assert.equal(r.vectorsKept, 1);
  assert.equal(r.needReembed, 2);
  const byId = Object.fromEntries(store.chunks.map((c) => [c.mailId, c]));
  assert.ok(byId.a.vec instanceof Float32Array && byId.a.model === "m1");
  assert.equal(byId.b.vec, null);
  assert.equal(byId.b.model, "");
  assert.equal(store.state.get("migrate-rolodex:last-id"), "c");
  assert.deepEqual(r.skippedAux, ["mail_body", "mail_attachment", "mail_sync_run"]);
});

test("--keep-vectors keeps all; resumes from state", async () => {
  const store = new FakeStore();
  store.state.set("migrate-rolodex:last-id", "a");
  const r = await migrate(new FakeSource(), store as unknown as MailStore, { ...base, execute: true, keepVectors: true });
  assert.deepEqual(store.mails.map((m) => m.id), ["b", "c"]);
  assert.equal(r.vectorsKept, 1);
});

test("parseVector / parseArgs / sameServer", () => {
  assert.deepEqual(Array.from(parseVector("[1,2.5]")!), [1, 2.5]);
  assert.equal(parseVector(""), null);
  assert.equal(parseVector(null), null);
  const a = parseArgs(["--from", "u", "--execute", "--keep-vectors"]);
  assert.equal(a.execute, true);
  assert.equal(a.fromSchema, "rolodex");
  assert.equal(parseArgs(["--from", "u"]).execute, false);
  assert.ok(sameServer(pgUrl("a", "b", "h:5432/db"), pgUrl("x", "y", "h/db")));
  assert.ok(!sameServer(pgUrl("a", "b", "h:5432/db"), pgUrl("a", "b", "h2:5432/db")));
});

test("PgRolodexSource reads halfvec text, falls back to text vec", async () => {
  const db: Db = {
    async end() {},
    async query(sql) {
      if (sql.includes("information_schema")) return { rows: [{ x: 1 }] };
      if (sql.includes("FROM rolodex.mail WHERE id")) return { rows: [{ id: "a", db: "d", kind: "broadcast", to_json: '["x@y.z"]', cc_json: "[]" }] };
      if (sql.includes("FROM rolodex.mail_chunk")) return { rows: [
        { mail_id: "a", seq: 0, text: "t", source: "body", model: "m1", vec: "", emb_text: "[0.5,1]" },
        { mail_id: "a", seq: 1, text: "t", source: "body", model: "m1", vec: "[3,4]", emb_text: null },
      ] };
      return { rows: [] };
    },
  };
  const p = await new PgRolodexSource(db, "rolodex").page("", 10);
  assert.equal(p.mails[0].kind, "broadcast");
  assert.deepEqual(p.mails[0].to, ["x@y.z"]);
  assert.deepEqual(Array.from(p.chunks[0].vec!), [0.5, 1]);
  assert.deepEqual(Array.from(p.chunks[1].vec!), [3, 4]);
});

test("same-server SQL copy: keyset batches, resumable, never touches mail_person", async () => {
  const sql: string[] = [];
  const ids = ["a", "b", "c"];
  const db: Db = {
    async end() {},
    async query(s, p) {
      sql.push(s);
      if (s.includes("max(id)")) {
        const rest = ids.filter((i) => i > String(p![0])).slice(0, Number(p![1]));
        return { rows: [{ hi: rest.length ? rest[rest.length - 1] : null }] };
      }
      return { rows: [] };
    },
  };
  let st = "";
  const noState = { get: async () => undefined, set: async (v: string) => { st = v; } };
  await copyBySql(db, "rolodex", "devon", { ...base, execute: true }, true, noState);
  assert.equal(st, "c");
  assert.equal(sql.filter((s) => s.includes("INSERT INTO devon.mail_chunk")).length, 2);
  assert.ok(sql.some((s) => s.includes("emb")));
  assert.ok(sql.some((s) => s.includes("INSERT INTO devon.mail_sync_run")));
  assert.ok(!sql.some((s) => s.includes("mail_person")));
  await assert.rejects(copyBySql(db, "bad;drop", "devon", base, true, noState));
});
