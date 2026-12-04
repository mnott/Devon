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
