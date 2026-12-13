import test from "node:test";
import assert from "node:assert/strict";
import { PgMailStore } from "./pg-store.js";
import { FakeEmbedder } from "./fake-embedder.js";
import type { MailRecord } from "./types.js";

const url = process.env.DEVON_TEST_PG_URL;

test("postgres store: init, upsert, hybrid search, filters, export", async (t) => {
  if (!url) return t.skip("DEVON_TEST_PG_URL not set");
  const emb = new FakeEmbedder(768);
  const schema = `devon_test_${process.pid}`;
  const s = new PgMailStore({ backend: "postgres", postgresUrl: url, postgresSchema: schema, embedder: { url: "", model: emb.model, dim: 768 } });
  try {
    await s.init();
    const mk = (id: string, o: Partial<MailRecord>): MailRecord => ({ id, db: "Mail", dtUuid: `U-${id}`, date: "2026-01-10", subject: "s", fromAddr: "alice@acme.com", fromName: "Alice", to: ["bob@example.org"], cc: [], threadId: "", kind: "person", ...o });
    const texts: Record<string, string> = { a: "quarterly budget review with forecasts", b: "pizza for lunch on friday" };
    await s.upsertMail(mk("a", { subject: "Budget review" }));
    await s.upsertMail(mk("b", { subject: "Lunch", fromAddr: "carol@other.net", fromName: "Carol", date: "2025-01-01" }));
    for (const id of ["a", "b"]) {
      const v = (await emb.embed([texts[id]]))[0];
      await s.replaceChunks(id, [{ mailId: id, seq: 0, text: texts[id] + "\u0000", source: "body", vec: v, model: emb.model }]);
    }
    const q = (await emb.embed(["quarterly budget"]))[0];
    assert.equal((await s.search("quarterly budget", q, {}, 5))[0].mailId, "a");
    assert.deepEqual((await s.search("lunch", null, { company: "other.net" }, 5)).map((h) => h.mailId), ["b"]);
    assert.deepEqual((await s.search("review", q, { since: "2026-01-01" }, 5)).map((h) => h.mailId), ["a"]);
    assert.deepEqual(await s.missingIds(["a", "zz"]), ["zz"]);
    const st = await s.status(emb.model);
    assert.equal(st.mails, 2);
    assert.equal(st.embeddedChunks, 2);
    const page = await s.exportPage("", 10);
    assert.equal(page.chunks.length, 2);
    assert.equal(page.chunks[0].vec!.length, 768);
    await s.ensureIndexes();
  } finally {
    await s.dropSchema();
    await s.close();
  }
});

test("postgres store: status ignores empty/future dates; repairDbNames", async (t) => {
  if (!url) return t.skip("DEVON_TEST_PG_URL not set");
  const emb = new FakeEmbedder(768);
  const s = new PgMailStore({ backend: "postgres", postgresUrl: url, postgresSchema: `devon_test_${process.pid}_r`, embedder: { url: "", model: emb.model, dim: 768 } });
  try {
    await s.init();
    const mk = (id: string, o: Partial<MailRecord>): MailRecord => ({ id, db: "Mail", dtUuid: `U-${id}`, date: "2026-01-10", subject: "s", fromAddr: "alice@acme.com", fromName: "Alice", to: [], cc: [], threadId: "", kind: "person", ...o });
    for (const m of [mk("a", { date: "2024-03-03" }), mk("f", { date: "2032-10-27T17:18:47.000Z" }), mk("e", { date: "" }), mk("h1", { db: "3f" }), mk("h2", { db: "a" })]) await s.upsertMail(m);
    const q = (sql: string, p: unknown[]) => (s as unknown as { q(s: string, p: unknown[]): Promise<unknown> }).q(sql, p);
    await q("UPDATE mail SET dt_database = $1 WHERE id = $2", ["DevonThinkMail", "h1"]);
    await q("UPDATE mail SET dt_database = '' WHERE id = $1", ["h2"]);
    const st = await s.status(emb.model);
    assert.equal(st.newest, "2026-01-10");
    assert.equal(st.oldest, "2024-03-03");
    assert.equal(st.implausibleDates, 2);
    const dry = await s.repairDbNames(false);
    assert.deepEqual([dry.badRows, dry.fixable, dry.unresolved, dry.byDb], [2, 1, 1, { DevonThinkMail: 1 }]);
    assert.equal((await s.status(emb.model)).byDb["3f"], 1);
    await s.repairDbNames(true);
    const by = (await s.status(emb.model)).byDb;
    assert.deepEqual([by["3f"], by.DevonThinkMail, by.a], [undefined, 1, 1]);
    assert.equal((await s.repairDbNames(true)).fixable, 0);
  } finally {
    await s.dropSchema();
    await s.close();
  }
});

test("postgres store: reconcilePage generates $N placeholders matching param count", async () => {
  const s = new PgMailStore({ backend: "postgres", postgresUrl: "postgres://localhost/devon_test", postgresSchema: "devon_test", embedder: { url: "", model: "m", dim: 768 } });
  const captured: { sql: string; params: unknown[] }[] = [];
  (s as unknown as { pool: { query(sql: string, p: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> } }).pool = {
    query: async (sql: string, p: unknown[]) => { captured.push({ sql, params: p }); return { rows: [] }; },
    end: async () => {},
  };
  try {
    await s.reconcilePage("a", 10, { dbs: ["Mail"], since: "2026-01-01", alwaysDbs: ["Archive"] });
    const { sql, params } = captured[0];
    assert.match(sql, /\$2/);
    assert.match(sql, /\$3/);
    assert.match(sql, /\$4/);
    assert.equal(params.length, 6);
    assert.equal(params[0], "a");
    assert.deepEqual(params[1], ["Mail"]);
    assert.equal(params[2], "2026-01-01");
    assert.equal(params[3], "2026-01-01");
    assert.deepEqual(params[4], ["Archive"]);
    assert.equal(params[5], 10);
    assert.match(sql, /LIMIT \$6/);
  } finally {
    await s.close();
  }
});
