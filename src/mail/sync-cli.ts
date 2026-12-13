/**
 * sync-cli.ts — `devon mail-sync` CLI: incremental mail index sync for the
 * operator's DEVONthink archive AppleScript. Shares the same syncMail code path
 * as the mail_sync MCP tool (no copy). Executes by default (never `full`),
 * prints one summary line per database, exits 0 on success.
 *
 * Safe to fire from AppleScript in the background: a lock file prevents two
 * runs from overlapping (second run exits 0 with "already running"); details
 * are appended to ~/Library/Logs/devon-mail-sync.log (timestamped).
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { syncMail, type SyncResult } from "./ingest.js";
import { formatReconcile } from "./reconcile.js";
import { DEFAULT_BUDGET_MIN } from "../tools/mail/index.js";
import type { Embedder, MailStore } from "./types.js";
import type { JxaExecutor } from "../jxa/executor.js";

export interface SyncCliArgs {
  databases: string[] | undefined;
  budgetMin: number;
  dryRun: boolean;
  quiet: boolean;
}

export function parseArgs(argv: string[]): SyncCliArgs {
  const a: SyncCliArgs = { databases: undefined, budgetMin: DEFAULT_BUDGET_MIN, dryRun: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--db") {
      const v = argv[++i];
      if (v) (a.databases ??= []).push(v);
    } else if (k === "--budget-min") {
      const v = parseInt(argv[++i] ?? "", 10);
      if (Number.isFinite(v) && v > 0) a.budgetMin = v;
    } else if (k === "--dry-run") a.dryRun = true;
    else if (k === "--quiet") a.quiet = true;
  }
  return a;
}

export function defaultLogPath(): string {
  return join(homedir(), "Library", "Logs", "devon-mail-sync.log");
}

function appendLog(logPath: string, msg: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const ts = new Date().toISOString();
    appendFileSync(logPath, `[${ts}] ${msg}\n`);
  } catch { /* logging must never break the sync */ }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Acquire the lock file (wx = create-only). Stale locks (dead pid, or unreadable
 *  garbage older than 24 h) are stolen. Returns a release function, or undefined
 *  when another live run holds it. */
export function acquireLock(lockPath: string): (() => void) | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => { try { unlinkSync(lockPath); } catch { /* already gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      let stale = false;
      try {
        const pid = parseInt(readFileSync(lockPath, "utf8").trim(), 10);
        if (Number.isFinite(pid) && pidAlive(pid)) return undefined;
        stale = true;
      } catch {
        try {
          const ageMs = Date.now() - statSync(lockPath).mtimeMs;
          stale = ageMs > 24 * 60 * 60_000;
        } catch { stale = true; }
      }
      if (!stale) return undefined;
      try { unlinkSync(lockPath); } catch { return undefined; }
    }
  }
  return undefined;
}

export interface SyncCliDeps {
  syncMail?: typeof syncMail;
  store?: MailStore;
  embedder?: Embedder;
  executor?: JxaExecutor;
  logPath?: string;
  lockPath?: string;
  out?: (l: string) => void;
  err?: (l: string) => void;
}

export async function runSyncCli(argv: string[], deps: SyncCliDeps = {}): Promise<number> {
  const args = parseArgs(argv);
  const out = deps.out ?? ((l: string) => process.stdout.write(l + "\n"));
  const err = deps.err ?? ((l: string) => process.stderr.write(l + "\n"));
  const logPath = deps.logPath ?? defaultLogPath();
  const lockPath = deps.lockPath ?? logPath + ".lock";

  const release = acquireLock(lockPath);
  if (!release) {
    out("already running");
    return 0;
  }
  try {
    appendLog(logPath, `start (dryRun=${args.dryRun}, databases=${args.databases?.join(",") ?? "all open"}, budgetMin=${args.budgetMin})`);

    let sync = deps.syncMail;
    let store = deps.store;
    let embedder = deps.embedder;
    let executor = deps.executor;
    if (!sync) {
      const { openStore, loadMailConfig } = await import("./config.js");
      const { OllamaEmbedder } = await import("./embedder.js");
      const { OsascriptExecutor } = await import("../jxa/executor.js");
      const { syncTimeoutMs } = await import("../tools/mail/index.js");
      const cfg = loadMailConfig();
      store = await openStore(cfg);
      embedder = new OllamaEmbedder(cfg.embedder);
      executor = new OsascriptExecutor({ timeout: syncTimeoutMs() });
      sync = syncMail;
    }
    if (!store || !embedder || !executor) throw new Error("mail-sync: missing store/embedder/executor");

    const result: SyncResult = await sync({
      store,
      embedder,
      executor,
      databases: args.databases,
      dryRun: args.dryRun,
      full: false,
      deadline: Date.now() + args.budgetMin * 60_000,
      log: (m) => appendLog(logPath, m),
    });

    let failed = false;
    for (const [db, rep] of Object.entries(result.databases)) {
      if (rep.error) {
        failed = true;
        err(`${db}: error: ${rep.error}`);
        appendLog(logPath, `${db}: error: ${rep.error}`);
        continue;
      }
      const line = `${db}: +${rep.indexed} indexed, ${rep.embedded} chunks embedded`;
      if (!args.quiet) out(line);
      appendLog(logPath, line);
      if (rep.failed?.length) {
        appendLog(logPath, `${db}: ${rep.failed.length} mail(s) failed`);
      }
      if (rep.remaining) appendLog(logPath, `${db}: ${rep.remaining} remaining (partial)`);
    }
    if (result.reconcile) {
      const line = `reconcile: ${formatReconcile(result.reconcile)}`;
      if (!args.quiet) out(line);
      appendLog(logPath, line);
      for (const e of result.reconcile.errors) appendLog(logPath, `reconcile error: ${e}`);
    }
    if (result.notStarted?.length) appendLog(logPath, `not started: ${result.notStarted.join(",")}`);
    if (result.partial) appendLog(logPath, "partial: time budget spent");
    appendLog(logPath, "done");
    if (failed) return 1;
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    err(`mail-sync failed: ${msg}`);
    appendLog(logPath, `failed: ${msg}`);
    return 1;
  } finally {
    release();
  }
}
