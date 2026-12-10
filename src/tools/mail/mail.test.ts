import { test } from "node:test";
import assert from "node:assert/strict";
import { createMailTools, syncTimeoutMs } from "./index.js";
import { zipIndex } from "../../mail/ingest.js";
import { FakeEmbedder } from "../../mail/fake-embedder.js";
import { FakeExecutor, MemStore, raw } from "../../mail/test-support.js";

const H = "From: Ann <ann@acme.com>\nTo: me@x.org\nSubject: Hi\n\nb";

function setup() {
  const store = new MemStore();
  const executor = new FakeExecutor({ open: ["Mail"], archives: {}, mails: { Mail: [raw("U1", "2024-01-01T00:00:00.000Z", H)] } });
  const tools = createMailTools({ store, embedder: new FakeEmbedder(), executor });
  const t = (n: string) => tools.find((x) => x.name === n)!;
  return { store, t, tools };
}

test("six tools with caveat in descriptions", () => {
  const { tools } = setup();
  assert.deepEqual(tools.map((x) => x.name).sort(), ["mail_by_address", "mail_reclassify", "mail_repair_db", "mail_search", "mail_status", "mail_sync"]);
  for (const x of tools.filter((y) => y.name !== "mail_status")) assert.match(x.description, /empty result is not proof of absence/);
});

test("mail_sync defaults to dry run; real run then by_address and status", async () => {
  const { store, t } = setup();
  const d = (await t("mail_sync").run({})) as { dryRun: boolean; databases: Record<string, { indexed: number }> };
  assert.equal(d.dryRun, true); assert.equal(d.databases.Mail.indexed, 1); assert.equal(store.mails.size, 0);
  await t("mail_sync").run({ dryRun: false });
  assert.equal(store.mails.size, 1);
  const b = (await t("mail_by_address").run({ address: "ANN@acme.com" })) as { count: number; mails: { link: string }[] };
  assert.equal(b.count, 1); assert.equal(b.mails[0].link, "x-devonthink-item://U1");
  const s = (await t("mail_status").run({})) as { mails: number; backend: string };
  assert.equal(s.mails, 1); assert.equal(s.backend, "sqlite");
});

test("mail_search returns count/hits; invalid args give error", async () => {
  const { t } = setup();
  const r = (await t("mail_search").run({ query: "x" })) as { count: number; hits: unknown[] };
  assert.equal(r.count, 0); assert.deepEqual(r.hits, []);
  assert.ok("error" in ((await t("mail_search").run({})) as object));
});

test("zipIndex zips property columns, drops non-emails, applies cursor, sorts oldest first", () => {
  const rows = zipIndex(
    { uuid: ["C", "A", "B", "X"], type: ["email", "email", "email", "pdf"], added: ["2024-03", "2024-01", "2024-02", "2024-04"], name: ["c", "a", "b", "x"], path: ["/c", "", "/b", "/x"] },
  );
  assert.deepEqual(rows.map((r) => [r.uuid, r.name, r.path]), [["A", "a", undefined], ["B", "b", "/b"], ["C", "c", "/c"]]);
  assert.deepEqual(zipIndex({ uuid: ["A", "B", "C"], added: ["2024-01", "2024-02", "2024-03"] }, { added: "2024-02", uuid: "B" }).map((r) => r.uuid), ["C"]);
});

test("incremental cut uses the checkpoint; full ignores it", async () => {
  const { store, t } = setup();
  await t("mail_sync").run({ dryRun: false });
  assert.ok(store.state.get("ingest:Mail"));
  const ex = new FakeExecutor({ open: ["Mail"], archives: {}, mails: { Mail: [raw("U1", "2024-01-01T00:00:00.000Z", H), raw("U2", "2024-02-01T00:00:00.000Z", H)] } });
  const sync = createMailTools({ store, embedder: new FakeEmbedder(), executor: ex }).find((x) => x.name === "mail_sync")!;
  const r = (await sync.run({ dryRun: false })) as { databases: Record<string, { read: number; indexed: number }> };
  assert.equal(r.databases.Mail.read, 1); assert.equal(r.databases.Mail.indexed, 1);
  assert.ok(ex.calls.some((l) => l === "text U2"));
  ex.calls.length = 0;
  const f = (await sync.run({ dryRun: false, full: true })) as { databases: Record<string, { read: number; skipped: number; indexed: number }> };
  assert.equal(f.databases.Mail.read, 2); assert.equal(f.databases.Mail.skipped, 2); assert.equal(f.databases.Mail.indexed, 0);
  assert.deepEqual(ex.calls.filter((l) => l.startsWith("text")), []);
});

test("timeout in one database is reported there and the others continue", async () => {
  const ex = new FakeExecutor({
    open: ["Big", "Eingang"], archives: {}, failDb: "Big", failMsg: "spawnSync /bin/sh ETIMEDOUT",
    mails: { Eingang: [raw("E1", "2024-01-01T00:00:00.000Z", H)] },
  });
  const sync = createMailTools({ store: new MemStore(), embedder: new FakeEmbedder(), executor: ex }).find((x) => x.name === "mail_sync")!;
  const r = (await sync.run({ dryRun: false })) as { databases: Record<string, { error?: string; indexed: number }> };
  assert.match(r.databases.Big.error ?? "", /ETIMEDOUT/);
  assert.equal(r.databases.Eingang.indexed, 1); assert.equal(r.databases.Eingang.error, undefined);
});

test("sync timeout: arg beats env beats 30 min default", () => {
  const old = process.env.DEVON_MAIL_TIMEOUT_MS;
  delete process.env.DEVON_MAIL_TIMEOUT_MS;
  assert.equal(syncTimeoutMs(), 30 * 60_000);
  process.env.DEVON_MAIL_TIMEOUT_MS = "5000";
  assert.equal(syncTimeoutMs(), 5000); assert.equal(syncTimeoutMs(9), 9);
  if (old === undefined) delete process.env.DEVON_MAIL_TIMEOUT_MS; else process.env.DEVON_MAIL_TIMEOUT_MS = old;
});
