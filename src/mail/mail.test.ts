import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteMailStore } from "./sqlite-store.js";
import { FakeEmbedder } from "./fake-embedder.js";
import { OllamaEmbedder } from "./embedder.js";
import { searchMail, mailStatus } from "./search.js";
import { chunkText, cleanBody, textQuality } from "./chunker.js";
import { classifyKind } from "./kind.js";
import { loadMailConfig, saveMailConfig, openStore } from "./config.js";
import type { MailChunkInput, MailKind, MailRecord } from "./types.js";

const emb = new FakeEmbedder(64);
const tmp = (): string => mkdtempSync(join(tmpdir(), "devon-mail-"));

const mk = (id: string, o: Partial<MailRecord> = {}): MailRecord => ({
  id, db: "Mail", dtUuid: `UUID-${id}`, date: "2026-01-10", subject: `subject ${id}`, fromAddr: "alice@acme.com", fromName: "Alice",
  to: ["bob@example.org"], cc: [], threadId: "", kind: "person", ...o,
});

async function put(s: SqliteMailStore, m: MailRecord, texts: string[], embed = true): Promise<void> {
  await s.upsertMail(m);
  const vecs = embed ? await emb.embed(texts) : texts.map(() => null);
  const chunks: MailChunkInput[] = texts.map((text, seq) => ({ mailId: m.id, seq, text, source: "body", vec: vecs[seq], model: vecs[seq] ? emb.model : "" }));
  await s.replaceChunks(m.id, chunks);
}

async function fixture(): Promise<{ s: SqliteMailStore; dir: string }> {
  const dir = tmp();
  const s = new SqliteMailStore(join(dir, "i.db"), 64);
  await s.init();
  await put(s, mk("m1", { subject: "Quarterly budget review" }), ["the quarterly budget review meeting covers spending and forecasts"]);
  await put(s, mk("m2", { subject: "Lunch plans", fromAddr: "carol@other.net", fromName: "Carol", to: ["alice@acme.com"], date: "2025-06-01", kind: "broadcast" }), ["lets get pizza for lunch on friday"]);
  await put(s, mk("m3", { subject: "Holiday photos", fromAddr: "dave@acme.com", fromName: "Dave", date: "2024-03-03", kind: "list" }), ["attached are the photos from our holiday at the beach"]);
  return { s, dir };
}

test("upsert, chunks, hasMail, missingIds", async () => {
  const { s, dir } = await fixture();
  assert.equal(await s.hasMail("m1"), true);
  assert.equal(await s.hasMail("zz"), false);
  assert.deepEqual(await s.missingIds(["m1", "x", "m3", "y"]), ["x", "y"]);
  await s.upsertMail(mk("m1", { subject: "changed" })); // keeps chunks
  const st = await s.status(emb.model);
  assert.equal(st.mails, 3);
  assert.equal(st.chunks, 3);
  await s.close(); rmSync(dir, { recursive: true });
});

test("hybrid search ranks keyword+semantic match first", async () => {
  const { s, dir } = await fixture();
  const r = await searchMail(s, emb, { query: "quarterly budget forecasts", limit: 3 });
  assert.equal(r.degraded, undefined);
  assert.equal(r.hits[0].mailId, "m1");
  assert.equal(r.hits[0].link, "x-devonthink-item://UUID-m1");
  assert.ok(r.hits[0].snippet.includes("budget"));
  const k = await s.search("pizza", null, {}, 5);
  assert.deepEqual(k.map((h) => h.mailId), ["m2"]);
  await s.search('"foo" AND (bar OR ) * NEAR(', null, {}, 5); // hostile query must not throw
  await s.close(); rmSync(dir, { recursive: true });
});

test("filters person/company/since/addresses/kinds", async () => {
  const { s, dir } = await fixture();
  const qv = (await emb.embed(["the"]))[0];
  const ids = async (f: object) => (await s.search("the", qv, f, 10)).map((h) => h.mailId).sort();
  assert.deepEqual(await ids({ person: "carol" }), ["m2"]);
  assert.deepEqual(await ids({ person: "BOB" }), ["m1", "m3"]);
  assert.deepEqual(await ids({ company: "acme.com" }), ["m1", "m2", "m3"]);
  assert.deepEqual(await ids({ company: "other.net" }), ["m2"]);
  assert.deepEqual(await ids({ since: "2025-01-01" }), ["m1", "m2"]);
  assert.deepEqual(await ids({ addresses: ["dave@acme.com"] }), ["m3"]);
  assert.deepEqual(await ids({ kinds: ["list" as MailKind] }), ["m3"]);
  assert.equal((await s.byAddress("alice@acme.com", {})).length, 2);
  assert.equal((await s.byAddress("alice@acme.com", { since: "2026-01-01" })).length, 1);
  await s.close(); rmSync(dir, { recursive: true });
});

test("status counts, modelMismatch, chunksToEmbed, setVector, state", async () => {
  const { s, dir } = await fixture();
  await put(s, mk("m4"), ["no vector yet"], false);
  await s.upsertMail(mk("m5"));
  let st = await s.status(emb.model);
  assert.equal(st.embeddedChunks, 3);
  assert.equal(st.missingChunks, 1);
  assert.equal(st.mailsWithoutChunks, 1);
  assert.equal(st.modelMismatch, false);
  assert.equal(st.byKind.person, 3);
  assert.equal(st.oldest, "2024-03-03");
  assert.equal(st.newest, "2026-01-10");
  assert.equal(st.byDb.Mail, 5);
  assert.equal((await s.status("other-model")).modelMismatch, true);
  const todo = await s.chunksToEmbed(10);
  assert.deepEqual(todo.map((t) => `${t.mailId}:${t.seq}`), ["m4:0"]);
  assert.equal((await s.chunksToEmbed(10, "other-model")).length, 4);
  await s.setVector("m4", 0, (await emb.embed(["x"]))[0], emb.model);
  st = await s.status(emb.model);
  assert.equal(st.missingChunks, 0);
  await s.setState("ckpt:Mail", "42");
  assert.equal(await s.getState("ckpt:Mail"), "42");
  assert.equal(await s.getState("nope"), undefined);
  await s.close(); rmSync(dir, { recursive: true });
});

test("export/import roundtrip keeps vectors", async () => {
  const { s, dir } = await fixture();
  const d2 = tmp();
  const t = new SqliteMailStore(join(d2, "t.db"), 64);
  await t.init();
  let after = "";
  for (;;) {
    const page = await s.exportPage(after, 2);
    if (!page.mails.length) break;
    await t.importPage(page);
    after = page.mails[page.mails.length - 1].id;
  }
  const a = await s.exportPage("", 10);
  const b = await t.exportPage("", 10);
  assert.deepEqual(b.mails, a.mails);
  assert.equal(b.chunks.length, 3);
  assert.deepEqual(Array.from(b.chunks[0].vec!), Array.from(a.chunks[0].vec!));
  assert.equal(b.chunks[0].model, emb.model);
  assert.equal((await t.search("pizza", null, {}, 3))[0].mailId, "m2");
  await s.close(); await t.close(); rmSync(dir, { recursive: true }); rmSync(d2, { recursive: true });
});

test("embedder failure degrades to keyword-only", async () => {
  const { s, dir } = await fixture();
  const bad = new OllamaEmbedder({ url: "http://127.0.0.1:9", model: "snowflake-arctic-embed", dim: 64 }, 2000);
  const r = await searchMail(s, bad, { query: "pizza" });
  assert.match(r.degraded ?? "", /unreachable/);
  assert.equal(r.hits[0].mailId, "m2");
  assert.equal((await mailStatus(s, bad)).mails, 3);
  await s.close(); rmSync(dir, { recursive: true });
});

test("chunker: cleanBody, chunkText, quality gate", () => {
  const body = "Hello Bob,\n\nplease see below.\n\n> quoted line\nOn Mon, Jan 5, 2026 at 10:00 Alice <a@b.c> wrote:\n> older\n";
  assert.equal(cleanBody(body), "Hello Bob,\n\nplease see below.");
  assert.equal(cleanBody("text   with\u0000  spaces\n-- \nSig Name"), "text with spaces");
  const long = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
  const ch = chunkText(long, { max: 300, overlap: 50 });
  assert.ok(ch.length > 5);
  assert.ok(ch.every((c) => c.length <= 360));
  assert.deepEqual(chunkText("short text"), ["short text"]);
  assert.deepEqual(chunkText("   "), []);
  assert.equal(textQuality("�".repeat(10) + "abc").ok, false);
  assert.equal(textQuality("@@@@ #### ~~~~ !!!! ???? %%%% ^^^^ &&&& ab").ok, false);
  assert.equal(textQuality("Ordinary sentence with words.").ok, true);
  assert.deepEqual(chunkText("�".repeat(50) + " junk"), []);
});

test("kind classification", () => {
  assert.equal(classifyKind({ from: "A <a@x.com>", to: ["b@y.com"], subject: "hi" }), "person");
  assert.equal(classifyKind({ from: "a@x.com", listId: "<l.x.com>" }), "bulk");
  assert.equal(classifyKind({ from: "a@x.com", listUnsubscribe: "<mailto:u@x.com>" }), "bulk");
  assert.equal(classifyKind({ from: "a@x.com", precedence: "bulk" }), "bulk");
  assert.equal(classifyKind({ from: "a@x.com", autoSubmitted: "auto-generated" }), "notification");
  assert.equal(classifyKind({ from: "a@x.com", autoSubmitted: "no" }), "person");
  assert.equal(classifyKind({ from: "noreply@x.com" }), "notification");
  assert.equal(classifyKind({ from: "a@x.com", contentType: "text/calendar; method=REQUEST" }), "calendar");
  assert.equal(classifyKind({ from: "a@x.com", subject: "Accepted: Meeting" }), "calendar");
  assert.equal(classifyKind({ from: "a@x.com", to: ["1@a.b", "2@a.b", "3@a.b"], cc: ["4@a.b", "5@a.b"] }), "broadcast");
  assert.equal(classifyKind({ from: "jobalerts-noreply@example.com", to: ["me@y.com"] }), "notification");
  assert.equal(classifyKind({ from: "no_reply@email.example.com", to: ["me@y.com"] }), "notification");
  assert.equal(classifyKind({ from: "dmarcreport@example.com", to: ["me@y.com"] }), "notification");
  assert.equal(classifyKind({ from: "robots@example.com", to: ["me@y.com"] }), "notification");
  assert.equal(classifyKind({ from: "messages-noreply@example.com", to: ["me@y.com"] }), "notification");
  assert.equal(classifyKind({ from: "newsletter@info.example.com", to: ["me@y.com"] }), "bulk");
  assert.equal(classifyKind({ from: "updates@example.com", to: ["me@y.com"] }), "bulk");
  assert.equal(classifyKind({ from: "x@alerts.example.com", to: ["me@y.com"] }), "bulk");
  assert.equal(classifyKind({ from: "jane.doe@example.com", to: ["me@y.com"] }), "person");
  assert.equal(classifyKind({ from: "jane@info.com", to: ["me@y.com"] }), "person");
  assert.equal(classifyKind({ from: "newsletter@info.example.com" }, true), "person");
});

test("reclassify", async () => {
  const { MemStore } = await import("./test-support.js");
  const { reclassifyKinds } = await import("./reclassify.js");
  const store = new MemStore();
  const mkRow = (id: string, fromAddr: string, kind: MailKind, to: string[] = ["me@y.com"]) => ({
    id, db: "Mail", dtUuid: `U-${id}`, date: "2026-01-10", subject: `s ${id}`, fromAddr, fromName: "", to, cc: [], threadId: "", kind,
  });
  await store.upsertMail(mkRow("1", "jobalerts-noreply@example.com", "person"));
  await store.upsertMail(mkRow("2", "jobalerts-noreply@example.com", "person"));
  await store.upsertMail(mkRow("3", "newsletter@info.example.com", "person"));
  await store.upsertMail(mkRow("4", "jane.doe@example.com", "person"));
  await store.upsertMail(mkRow("5", "me@y.com", "person", ["newsletter@info.example.com"]));
  await store.upsertMail(mkRow("6", "x@y.com", "bulk"));

  const dry = await reclassifyKinds(store, { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.scanned, 6);
  assert.equal(dry.changed, 2);
  assert.equal(store.mails.get("1")!.kind, "person");
  assert.equal(dry.topSenders[0].sender, "jobalerts-noreply@example.com");
  assert.equal(dry.topSenders[0].kind, "notification");
  assert.equal(dry.topSenders[0].mails, 2);

  const applied = await reclassifyKinds(store, { dryRun: false });
  assert.equal(applied.after.notification, 2);
  assert.equal(store.mails.get("1")!.kind, "notification");
  assert.equal(store.mails.get("2")!.kind, "notification");
  assert.equal(store.mails.get("3")!.kind, "person"); // written to by me@y.com
  assert.equal(store.mails.get("6")!.kind, "bulk");
});

test("config: 0600 file, 0700 dir, keeps other keys, defaults, env pg override", async () => {
  const dir = tmp();
  const home = join(dir, "dh");
  process.env.DEVON_HOME = home;
  delete process.env.DEVON_MAIL_PG_URL;
  try {
    const d = loadMailConfig();
    assert.equal(d.backend, "sqlite");
    assert.equal(d.sqliteFile, join(home, "mail-index.db"));
    assert.deepEqual(d.embedder, { url: "http://127.0.0.1:11434", model: "snowflake-arctic-embed", dim: 768 });
    saveMailConfig({ ...d, postgresSchema: "x" });
    assert.equal(statSync(join(home, "config.json")).mode & 0o777, 0o600);
    assert.equal(statSync(home).mode & 0o777, 0o700);
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    raw.other = 1;
    writeFileSync(join(home, "config.json"), JSON.stringify(raw));
    saveMailConfig({ ...d, embedder: { ...d.embedder, dim: 384 } });
    const raw2 = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    assert.equal(raw2.other, 1);
    assert.equal(loadMailConfig().embedder.dim, 384);
    process.env.DEVON_MAIL_PG_URL = "postgres://pg.example/db";
    const c = loadMailConfig();
    assert.equal(c.backend, "postgres");
    assert.equal(c.postgresUrl, "postgres://pg.example/db");
    delete process.env.DEVON_MAIL_PG_URL;
    const s = await openStore(loadMailConfig());
    assert.equal(s.backend, "sqlite");
    await s.init();
    await s.close();
  } finally {
    delete process.env.DEVON_HOME;
    delete process.env.DEVON_MAIL_PG_URL;
    rmSync(dir, { recursive: true });
  }
});

test("openStore returns an initialised store (state works without init)", async () => {
  const { openStore, defaultMailConfig } = await import("./config.js");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const cfg = { ...defaultMailConfig(), backend: "sqlite" as const, sqliteFile: join(mkdtempSync(join(tmpdir(), "devon-os-")), "m.db") };
  const store = await openStore(cfg);
  await store.setState("k", "v");
  assert.equal(await store.getState("k"), "v");
  await store.close();
});

test("openStore on an empty postgres schema initialises it, no overlapping-query warning", { skip: !process.env.DEVON_TEST_PG_URL }, async () => {
  const { openStore, defaultMailConfig } = await import("./config.js");
  const warnings: string[] = [];
  const onW = (w: Error) => warnings.push(w.message);
  process.on("warning", onW);
  const schema = `devon_t_${Date.now()}`;
  const cfg = { ...defaultMailConfig(), backend: "postgres" as const, postgresUrl: process.env.DEVON_TEST_PG_URL!, postgresSchema: schema };
  const store = await openStore(cfg);
  try {
    await store.setState("k", "v");
    assert.equal(await store.getState("k"), "v");
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(warnings.filter((m) => /already executing/.test(m)), []);
  } finally {
    process.off("warning", onW);
    const { default: pg } = await import("pg");
    const c = new pg.Client({ connectionString: process.env.DEVON_TEST_PG_URL }); await c.connect();
    await c.query(`DROP SCHEMA ${schema} CASCADE`); await c.end(); await store.close();
  }
});

test("rolodex scoring: cosine + 0.1 x keyword share + boost, best chunk per mail, richer hits", async () => {
  const { rankCands, rolodexScore } = await import("./common.js");
  const row = (id: string, subject: string, o: object = {}) => ({ id, dt_uuid: `U${id}`, date: `2026-01-0${id}`, subject, from_addr: "a@x.org", from_name: "Ann", to_json: JSON.stringify([{ addr: "b@y.org", name: "Bob" }]), db: "Mail", kind: "person", ...o });
  const ws = ["budget", "review"];
  // fixed numbers: 0.5 + 0.1 * (1/2) + 0.05 (subject matches, keyword-source mail) = 0.6
  assert.ok(Math.abs(rolodexScore({ row: row("1", "Budget"), text: "the budget", source: "body", sim: 0.5 }, ws, true) - 0.6) < 1e-9);
  assert.ok(Math.abs(rolodexScore({ row: row("1", "Budget"), text: "the budget", source: "body", sim: 0.5 }, ws, false) - 0.55) < 1e-9);
  const hits = rankCands([
    { row: row("1", "Budget"), text: "nothing", source: "body", sim: 0.4 },
    { row: row("1", "Budget"), text: "budget review", source: "attachment:2", sim: 0.45 }, // best chunk of mail 1: 0.45 + 0.1 + 0.05
    { row: row("2", "Other"), text: "budget review", source: "body", sim: 0.6 }, // 0.7
    { row: row("3", "Other"), text: "x", source: "body", sim: 0.6 }, // 0.6, ties mail 1: newer date first
  ], ws, new Set(["1"]), 10);
  assert.deepEqual(hits.map((h) => [h.mailId, h.score]), [["2", 0.7], ["3", 0.6], ["1", 0.6]]);
  assert.deepEqual(hits[2].attachment, { seq: 2, filename: "" });
  assert.equal(hits[2].snippet, "budget review");
  assert.equal(hits[0].attachment, undefined);
  assert.equal(hits[0].fromName, "Ann");
  assert.equal(hits[0].to, "Bob <b@y.org>");
});

test("sqlite search: rolodex ranking by default, rrf on request", async () => {
  const dir = tmp();
  const s = new SqliteMailStore(join(dir, "r.db"));
  await s.init();
  const unit = (i: number): Float32Array => { const v = new Float32Array(4); v[i] = 1; return v; };
  for (const [id, subj, i] of [["a", "Budget", 0], ["b", "Lunch", 1]] as const) {
    await s.upsertMail(mk(id, { subject: subj }));
    await s.replaceChunks(id, [{ mailId: id, seq: 0, text: id === "a" ? "the budget" : "pizza", source: "body", vec: unit(i), model: "m" }]);
  }
  const q = Float32Array.from([1, 0, 0, 0]);
  const r = await s.search("budget", q, {}, 5);
  assert.deepEqual(r.map((h) => [h.mailId, h.score]), [["a", 1.15], ["b", 0]]); // 1 + 0.1 kw + 0.05 boost; b: cosine 0
  assert.equal(r[0].fromName, "Alice");
  assert.equal(r[0].to, "bob@example.org");
  const f = await s.search("budget", q, {}, 5, { ranking: "rrf" });
  assert.equal(f[0].mailId, "a");
  await s.close(); rmSync(dir, { recursive: true });
});

test("status ignores empty/future dates; repairDbNames fixes hex-shard db from dt_database (sqlite)", async () => {
  const { s, dir } = await fixture();
  await put(s, mk("f1", { date: "2032-10-27T17:18:47.000Z" }), ["future"], false);
  await put(s, mk("e1", { date: "" }), ["empty"], false);
  await put(s, mk("h1", { db: "3f" }), ["shard"], false);
  await put(s, mk("h2", { db: "a" }), ["shard no name"], false);
  const raw = (s as unknown as { db: { prepare(q: string): { run(...a: unknown[]): void } } }).db;
  raw.prepare("UPDATE mail SET dt_database = ? WHERE id = ?").run("DevonThinkMail", "h1");
  raw.prepare("UPDATE mail SET dt_database = '' WHERE id = ?").run("h2");
  const st = await s.status(emb.model);
  assert.equal(st.newest, "2026-01-10");
  assert.equal(st.oldest, "2024-03-03");
  assert.equal(st.implausibleDates, 2);
  const dry = await s.repairDbNames(false);
  assert.deepEqual([dry.executed, dry.badRows, dry.fixable, dry.unresolved, dry.byDb], [false, 2, 1, 1, { DevonThinkMail: 1 }]);
  assert.equal((await s.status(emb.model)).byDb["3f"], 1);
  const ex = await s.repairDbNames(true);
  assert.equal(ex.fixable, 1);
  const by = (await s.status(emb.model)).byDb;
  assert.deepEqual([by["3f"], by.DevonThinkMail, by.a], [undefined, 1, 1]);
  assert.equal((await s.repairDbNames(true)).fixable, 0); // idempotent
  await s.close(); rmSync(dir, { recursive: true });
});

test("unlinkedPage + setDtLinks relabel db and fill dt_* (sqlite)", async () => {
  const { s, dir } = await fixture();
  await put(s, mk("u1", { db: "3f", dtUuid: "" }), ["x"], false);
  const page = await s.unlinkedPage("", 10);
  assert.deepEqual(page.map((m) => m.id), ["u1"]);
  await s.setDtLinks([{ id: "u1", db: "DevonThinkMail", dtUuid: "U-1", dtDatabase: "DevonThinkMail", dtPath: "/p.eml", dtLocation: "/2026/", at: "2026-12-13T00:00:00Z" }]);
  assert.deepEqual((await s.unlinkedPage("", 10)).length, 0);
  assert.equal((await s.status(emb.model)).byDb.DevonThinkMail, 1);
  await s.close(); rmSync(dir, { recursive: true });
});
