import { test } from "node:test";
import assert from "node:assert/strict";
import { syncMail } from "./ingest.js";
import { FakeEmbedder } from "./fake-embedder.js";
import { FakeExecutor, MemStore, raw } from "./test-support.js";
import type { Embedder } from "./types.js";

const PERSON = "From: Ann <ann@acme.com>\nTo: me@x.org\nSubject: Hi\nDate: Mon, 1 Jan 2024 10:00:00 +0000\nMessage-ID: <a@acme>\n\nbody";
const LIST = "From: news@x.com\nTo: me@x.org\nSubject: News\nList-Id: <n.x.com>\nList-Unsubscribe: <u>\n\nbody";

const mk = (): FakeExecutor =>
  new FakeExecutor({
    open: ["Mail"],
    archives: { "/a/old.dtBase2": "Old" },
    mails: {
      Mail: [raw("U1", "2024-01-01T00:00:00.000Z", PERSON), raw("U2", "2024-01-02T00:00:00.000Z", LIST), raw("U3", "2024-01-03T00:00:00.000Z", PERSON)],
      Old: [raw("O1", "2020-01-01T00:00:00.000Z", PERSON)],
    },
  });

class CountEmbedder extends FakeEmbedder { calls = 0; override async embed(t: string[]): Promise<Float32Array[]> { this.calls++; return super.embed(t); } }
const downEmbedder: Embedder = { model: "m", dim: 8, async embed(): Promise<Float32Array[]> { throw new Error("down"); } };

test("dry run writes nothing, embeds nothing, counts kinds", async () => {
  const store = new MemStore(); const emb = new CountEmbedder(); const ex = mk();
  const r = await syncMail({ store, embedder: emb, executor: ex, dryRun: true });
  assert.equal(store.writes, 0); assert.equal(emb.calls, 0);
  assert.equal(r.databases.Mail.indexed, 3);
  assert.equal(r.databases.Mail.byKind.person, 2);
  assert.equal(r.databases.Mail.byKind.bulk, 1);
});

test("real run indexes, second run is a no-op; list kind gets no chunks", async () => {
  const store = new MemStore(); const emb = new CountEmbedder(); const ex = mk();
  const r = await syncMail({ store, embedder: emb, executor: ex, batchSize: 2 });
  assert.equal(r.databases.Mail.indexed, 3);
  assert.equal(store.mails.size, 3);
  assert.equal(store.chunks.get("U2")?.length, 0);
  assert.ok((store.chunks.get("U1")?.length ?? 0) > 0);
  assert.ok(store.chunks.get("U1")![0].vec);
  assert.equal(store.mails.get("U1")!.fromAddr, "ann@acme.com");
  assert.ok(store.state.has("ingest:Mail"));
  const calls = emb.calls; const w = store.writes;
  const r2 = await syncMail({ store, embedder: emb, executor: ex, batchSize: 2 });
  assert.equal(r2.databases.Mail.indexed, 0);
  assert.equal(emb.calls, calls); assert.equal(store.writes, w);
});

test("limit stops and resumes", async () => {
  const store = new MemStore(); const ex = mk();
  const r = await syncMail({ store, embedder: new FakeEmbedder(), executor: ex, limit: 2, batchSize: 1 });
  assert.equal(r.stoppedBy, "limit"); assert.equal(store.mails.size, 2);
  await syncMail({ store, embedder: new FakeEmbedder(), executor: ex });
  assert.equal(store.mails.size, 3);
});

test("archive opened then closed exactly once, also when ingest throws", async () => {
  const ex = mk(); const store = new MemStore();
  await syncMail({ store, embedder: new FakeEmbedder(), executor: ex, databases: [], archives: ["/a/old.dtBase2"] });
  assert.deepEqual(ex.log, ["open Old", "close Old"]);
  assert.ok(store.mails.has("O1"));
  const ex2 = mk(); ex2.dt.failDb = "Old";
  const r = await syncMail({ store: new MemStore(), embedder: new FakeEmbedder(), executor: ex2, databases: [], archives: ["/a/old.dtBase2"] });
  assert.deepEqual(ex2.log, ["open Old", "close Old"]);
  assert.equal(r.databases.Old.error, "boom");
  assert.deepEqual(ex2.dt.open, ["Mail"]);
});

test("archives untouched by default", async () => {
  const ex = mk();
  await syncMail({ store: new MemStore(), embedder: new FakeEmbedder(), executor: ex });
  assert.deepEqual(ex.log, []);
});

test("embedder down stores chunks without vectors; backfill embeds later", async () => {
  const store = new MemStore(); const ex = mk();
  const r = await syncMail({ store, embedder: downEmbedder, executor: ex });
  assert.equal(r.databases.Mail.missing, 2);
  assert.equal(store.chunks.get("U1")![0].vec, null);
  assert.equal(store.chunks.get("U1")![0].model, "");
  const r2 = await syncMail({ store, embedder: new FakeEmbedder(), executor: ex, backfill: true });
  assert.equal(r2.backfilled, 2);
  assert.ok(store.chunks.get("U1")![0].vec);
});

test("same record in two databases is indexed once; a failing mail is recorded and the database continues", async () => {
  const ex = new FakeExecutor({ open: ["A", "B"], archives: {}, mails: {
    A: [raw("U1", "2024-01-01T00:00:00.000Z", PERSON), raw("U1", "2024-01-01T00:00:00.000Z", PERSON), raw("BAD", "2024-01-02T00:00:00.000Z", PERSON), raw("U3", "2024-01-03T00:00:00.000Z", PERSON)],
    B: [raw("U1", "2024-01-01T00:00:00.000Z", PERSON)],
  } });
  const store = new MemStore(); let replaced = 0;
  const orig = store.replaceChunks.bind(store);
  store.replaceChunks = async (id, c) => { if (id === "BAD") throw new Error('duplicate key value violates unique constraint "mail_chunk_pkey"'); replaced++; return orig(id, c); };
  const r = await syncMail({ store, embedder: new FakeEmbedder(), executor: ex });
  assert.equal(replaced, 2);
  assert.equal(r.databases.A.error, undefined);
  assert.deepEqual(r.databases.A.failed?.map((f) => f.id), ["BAD"]);
  assert.equal(r.databases.A.indexed, 2);
  assert.deepEqual([...store.mails.keys()].sort(), ["U1", "U3"]);
});

test("unreachable DEVONthink fails fast per database, no bulk read", async () => {
  const ex = mk(); ex.dt.unreachable = true;
  const r = await syncMail({ store: new MemStore(), embedder: new FakeEmbedder(), executor: ex, databases: ["Mail"], archives: ["/a/old.dtBase2"] });
  assert.equal(ex.probes, 1);
  assert.match(r.databases["Mail"].error!, /DEVONthink not reachable from this process \(launchd\/AppleEvents\)/);
  assert.match(r.databases["/a/old.dtBase2"].error!, /not reachable/);
  const r2 = await syncMail({ store: new MemStore(), embedder: new FakeEmbedder(), executor: ex });
  assert.match(r2.databases["DEVONthink"].error!, /not reachable/);
  assert.equal(ex.calls.length, 0);
});

test("probe passes the short timeout to the executor", async () => {
  const seen: (number | undefined)[] = [];
  const ex = mk(); const orig = ex.run.bind(ex);
  ex.run = (s, o) => { if (s.includes("OP:probe")) seen.push(o?.timeoutMs); return orig(s); };
  await syncMail({ store: new MemStore(), embedder: new FakeEmbedder(), executor: ex, dryRun: true });
  assert.deepEqual(seen, [15000]);
});

const slow = (ms: number): Embedder => ({ model: "m", dim: 8, async embed(t: string[]): Promise<Float32Array[]> { await new Promise((r) => setTimeout(r, ms)); return t.map(() => new Float32Array(8)); } });
const order = (ex: FakeExecutor): string[] => ex.calls.filter((c) => c.startsWith("text ")).flatMap((c) => c.slice(5).split(","));

test("newest first: newest mail before older, inbox database before archive-like database", async () => {
  const ex = new FakeExecutor({
    open: ["Archive", "Eingang"],
    archives: {},
    mails: {
      Archive: [raw("A1", "2020-01-01T00:00:00.000Z", PERSON)],
      Eingang: [raw("E1", "2024-01-01T00:00:00.000Z", PERSON), raw("E2", "2024-01-02T00:00:00.000Z", PERSON)],
    },
  });
  const store = new MemStore();
  await store.setState("ingest:Eingang", JSON.stringify({ added: "2023-01-01T00:00:00.000Z", uuid: "x" }));
  await syncMail({ store, embedder: new FakeEmbedder(), executor: ex, batchSize: 1 });
  assert.deepEqual(order(ex), ["E2", "E1", "A1"]);
});

test("budget stop returns partial with checkpoint and remaining, next run continues, new mail comes first", async () => {
  const mails = [1, 2, 3, 4].map((i) => raw(`M${i}`, `2024-01-0${i}T00:00:00.000Z`, PERSON));
  const dt = { open: ["Mail"], archives: {}, mails: { Mail: mails } };
  const store = new MemStore();
  const ex = new FakeExecutor(dt);
  const r = await syncMail({ store, embedder: slow(60), executor: ex, batchSize: 1, deadline: Date.now() + 30 });
  assert.equal(r.partial, true); assert.equal(r.stoppedBy, "deadline");
  assert.equal(r.databases.Mail.indexed, 1); assert.equal(r.databases.Mail.remaining, 3);
  assert.ok(store.mails.has("M4")); assert.ok(JSON.parse(store.state.get("ingest:Mail")!).top);
  // new mail arrives between runs
  mails.push(raw("M5", "2024-01-05T00:00:00.000Z", PERSON));
  const ex2 = new FakeExecutor(dt);
  const r2 = await syncMail({ store, embedder: new FakeEmbedder(), executor: ex2, batchSize: 1 });
  assert.equal(r2.partial, undefined);
  assert.deepEqual(order(ex2), ["M5", "M3", "M2", "M1"]);
  assert.equal(store.mails.size, 5);
  assert.deepEqual(JSON.parse(store.state.get("ingest:Mail")!), { added: "2024-01-05T00:00:00.000Z", uuid: "M5" });
  const r3 = await syncMail({ store, embedder: new FakeEmbedder(), executor: new FakeExecutor(dt) });
  assert.equal(r3.databases.Mail.indexed, 0);
});

test("inbox is not starved by a database with a backlog in progress (budget spent on the big one)", async () => {
  const big = [1, 2, 3, 4].map((i) => raw(`B${i}`, `2024-01-0${i}T00:00:00.000Z`, PERSON));
  const dt = { open: ["Big", "Eingang"], archives: {}, mails: { Big: big, Eingang: [raw("E1", "2024-02-01T00:00:00.000Z", PERSON)] } };
  const store = new MemStore();
  // Big: partial walk in progress (top B4 done, backlog below); Eingang never synced
  await store.setState("ingest:Big", JSON.stringify({ added: "", uuid: "", top: { added: "2024-01-04T00:00:00.000Z", uuid: "B4" }, floor: { added: "2024-01-04T00:00:00.000Z", uuid: "B4" } }));
  const ex = new FakeExecutor(dt);
  const r = await syncMail({ store, embedder: new FakeEmbedder(), executor: ex, batchSize: 1, limit: 1 });
  assert.equal(r.databases.Eingang?.indexed, 1);
  assert.ok(store.mails.has("E1"));
});

// ---------------------------------------------------------------- reconcile
import { reconcileIndex } from "./reconcile.js";
import type { MailRecord } from "./types.js";

const row = (id: string, db: string, dtUuid: string): MailRecord => ({ id, db, dtUuid, date: "2026-12-10T00:00:00.000Z", subject: "s", fromAddr: "a@b.c", fromName: "", to: [], cc: [], threadId: id, kind: "person" });
const recon = async (store: MemStore, records: NonNullable<ConstructorParameters<typeof FakeExecutor>[0]["records"]>, execute = true, open = ["Eingang", "DevonThinkMail"]) =>
  reconcileIndex(store, new FakeExecutor({ open, archives: {}, mails: {}, records }), { execute });

test("reconcile: moved record updates db and location", async () => {
  const store = new MemStore();
  await store.upsertMail(row("U1", "Eingang", "U1"));
  const r = await recon(store, { U1: { database: "DevonThinkMail", location: "/2026/Backup/", path: "/p" } });
  assert.equal(r.moved, 1);
  assert.equal(store.mails.get("U1")!.db, "DevonThinkMail");
  assert.equal(store.loc.get("U1")!.dtLocation, "/2026/Backup/");
  const dry = await recon(store, { U1: { database: "Eingang", location: "/x/" } }, false);
  assert.equal(dry.moved, 1);
  assert.equal(store.mails.get("U1")!.db, "DevonThinkMail");
});

test("reconcile: trashed record deletes row and chunks", async () => {
  const store = new MemStore();
  await store.upsertMail(row("U2", "Eingang", "U2"));
  await store.replaceChunks("U2", [{ mailId: "U2", seq: 0, text: "t", source: "body", vec: null, model: "" }]);
  const r = await recon(store, { U2: { database: "Eingang", location: "/Trash/", trash: true } });
  assert.equal(r.trashed, 1);
  assert.equal(store.mails.has("U2"), false);
  assert.equal(store.chunks.has("U2"), false);
});

test("reconcile: missing record deleted, but not when its database is closed", async () => {
  const store = new MemStore();
  await store.upsertMail(row("U3", "Eingang", "U3"));
  await store.upsertMail(row("U4", "Archiv", "U4"));
  const r = await recon(store, { U3: null, U4: null });
  assert.equal(r.gone, 1);
  assert.equal(r.skipped, 1);
  assert.equal(store.mails.has("U3"), false);
  assert.equal(store.mails.has("U4"), true);
});

test("reconcile: duplicate pair (<Message-ID> row vs uuid row) keeps the mail-db uuid row", async () => {
  const store = new MemStore();
  await store.upsertMail(row("D1", "Eingang", "D1"));
  await store.upsertMail(row("E1", "DevonThinkMail", "E1"));
  await store.upsertMail(row("<m1@x.org>", "Eingang", ""));
  await store.replaceChunks("<m1@x.org>", [{ mailId: "<m1@x.org>", seq: 0, text: "t", source: "body", vec: null, model: "" }]);
  const url = "mailto:a@b.c?in-reply-to=%3Cm1%40x.org%3E";
  const r = await recon(store, { D1: { database: "Eingang", location: "/Eingang/", url }, E1: { database: "DevonThinkMail", location: "/2026/", url } });
  assert.equal(r.duplicates, 2);
  assert.deepEqual([...store.mails.keys()], ["E1"]);
  assert.equal(store.chunks.has("<m1@x.org>"), false);
});
