import { test } from "node:test";
import assert from "node:assert/strict";
import { createMailTools } from "./index.js";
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

test("four tools with caveat in descriptions", () => {
  const { tools } = setup();
  assert.deepEqual(tools.map((x) => x.name).sort(), ["mail_by_address", "mail_search", "mail_status", "mail_sync"]);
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
