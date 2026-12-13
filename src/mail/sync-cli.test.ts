import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, acquireLock, runSyncCli } from "./sync-cli.js";
import type { SyncResult } from "./ingest.js";
import type { MailStore } from "./types.js";
import type { Embedder } from "./types.js";
import type { JxaExecutor } from "../jxa/executor.js";

const tmp = (): string => mkdtempSync(join(tmpdir(), "devon-sync-cli-"));

test("parseArgs: defaults execute, incremental, no databases", () => {
  const a = parseArgs([]);
  assert.equal(a.dryRun, false);
  assert.equal(a.databases, undefined);
  assert.ok(a.budgetMin > 0);
});

test("parseArgs: --db repeated, --budget-min, --dry-run, --quiet", () => {
  const a = parseArgs(["--db", "A", "--db", "B", "--budget-min", "5", "--dry-run", "--quiet"]);
  assert.deepEqual(a.databases, ["A", "B"]);
  assert.equal(a.budgetMin, 5);
  assert.equal(a.dryRun, true);
  assert.equal(a.quiet, true);
});

test("runSyncCli calls syncMail with execute + incremental (full:false)", async () => {
  const dir = tmp();
  try {
    const calls: any[] = [];
    const fakeSync = async (opts: any): Promise<SyncResult> => {
      calls.push(opts);
      return { dryRun: false, databases: { Mail: { read: 2, skipped: 0, indexed: 2, chunks: 4, embedded: 4, missing: 0, byKind: { person: 2 } } }, backfilled: 0 };
    };
    const out: string[] = [];
    const code = await runSyncCli(["--db", "Mail"], {
      syncMail: fakeSync as any,
      store: {} as MailStore,
      embedder: {} as Embedder,
      executor: {} as JxaExecutor,
      logPath: join(dir, "log.log"),
      lockPath: join(dir, "lock"),
      out: (l) => out.push(l),
    });
    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].full, false);
    assert.equal(calls[0].dryRun, false);
    assert.deepEqual(calls[0].databases, ["Mail"]);
    assert.ok(calls[0].deadline > Date.now());
    assert.ok(out.some((l) => l.includes("Mail: +2 indexed, 4 chunks embedded")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runSyncCli: dry-run flag passes through", async () => {
  const dir = tmp();
  try {
    const calls: any[] = [];
    const fakeSync = async (opts: any): Promise<SyncResult> => {
      calls.push(opts);
      return { dryRun: true, databases: {}, backfilled: 0 };
    };
    const code = await runSyncCli(["--dry-run"], {
      syncMail: fakeSync as any,
      store: {} as MailStore,
      embedder: {} as Embedder,
      executor: {} as JxaExecutor,
      logPath: join(dir, "log.log"),
      lockPath: join(dir, "lock"),
      out: () => {},
    });
    assert.equal(code, 0);
    assert.equal(calls[0].dryRun, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runSyncCli: database error exits 1", async () => {
  const dir = tmp();
  try {
    const fakeSync = async (): Promise<SyncResult> => ({
      dryRun: false,
      databases: { Mail: { read: 0, skipped: 0, indexed: 0, chunks: 0, embedded: 0, missing: 0, byKind: {}, error: "boom" } },
      backfilled: 0,
    });
    const code = await runSyncCli([], {
      syncMail: fakeSync as any,
      store: {} as MailStore,
      embedder: {} as Embedder,
      executor: {} as JxaExecutor,
      logPath: join(dir, "log.log"),
      lockPath: join(dir, "lock"),
      out: () => {},
      err: () => {},
    });
    assert.equal(code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lock: second run exits 0 with 'already running'", async () => {
  const dir = tmp();
  try {
    const lockPath = join(dir, "lock");
    const release = acquireLock(lockPath);
    assert.ok(release);
    const out: string[] = [];
    const code = await runSyncCli([], {
      syncMail: (async () => { throw new Error("should not run"); }) as any,
      store: {} as MailStore,
      embedder: {} as Embedder,
      executor: {} as JxaExecutor,
      logPath: join(dir, "log.log"),
      lockPath,
      out: (l) => out.push(l),
    });
    assert.equal(code, 0);
    assert.deepEqual(out, ["already running"]);
    release();
    // lock released: a new run proceeds
    const code2 = await runSyncCli([], {
      syncMail: (async () => ({ dryRun: false, databases: {}, backfilled: 0 })) as any,
      store: {} as MailStore,
      embedder: {} as Embedder,
      executor: {} as JxaExecutor,
      logPath: join(dir, "log.log"),
      lockPath,
      out: () => {},
    });
    assert.equal(code2, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lock: stale lock with dead pid is stolen", async () => {
  const dir = tmp();
  try {
    const lockPath = join(dir, "lock");
    writeFileSync(lockPath, "99999999");
    const release = acquireLock(lockPath);
    assert.ok(release);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
