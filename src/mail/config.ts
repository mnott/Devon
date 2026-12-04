/** mail/config.ts — ~/.devon/config.json (key "mailIndex"), mode 0600, and backend selection. */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MailIndexConfig, MailStore } from "./types.js";

export function devonHome(): string {
  return process.env.DEVON_HOME || join(homedir(), ".devon");
}

export function configPath(): string {
  return join(devonHome(), "config.json");
}

export function defaultMailConfig(): MailIndexConfig {
  return {
    backend: "sqlite",
    sqliteFile: join(devonHome(), "mail-index.db"),
    embedder: { url: "http://127.0.0.1:11434", model: "snowflake-arctic-embed", dim: 768 },
  };
}

function readRaw(): Record<string, unknown> {
  try {
    const j = JSON.parse(readFileSync(configPath(), "utf8"));
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Stored config merged over defaults; env DEVON_MAIL_PG_URL forces postgres. */
export function loadMailConfig(): MailIndexConfig {
  const def = defaultMailConfig();
  const stored = (readRaw().mailIndex ?? {}) as Partial<MailIndexConfig>;
  const cfg: MailIndexConfig = {
    ...def,
    ...stored,
    embedder: { ...def.embedder, ...(stored.embedder ?? {}) },
  };
  if (!cfg.sqliteFile) cfg.sqliteFile = def.sqliteFile;
  const pg = process.env.DEVON_MAIL_PG_URL;
  if (pg) {
    cfg.backend = "postgres";
    cfg.postgresUrl = pg;
  }
  return cfg;
}

/** Atomic write (tmp + rename), dir 0700, file 0600; other keys of the file are kept. */
export function saveMailConfig(cfg: MailIndexConfig): void {
  const dir = devonHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* not ours */ }
  const all = { ...readRaw(), mailIndex: cfg };
  const tmp = join(dir, `.config.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, configPath());
}

export function hasConfig(): boolean {
  return existsSync(configPath()) && readRaw().mailIndex !== undefined;
}

/** Open the store the config selects and initialise it (idempotent): callers never see a missing schema. */
export async function openStore(cfg: MailIndexConfig = loadMailConfig()): Promise<MailStore> {
  if (cfg.backend === "postgres") {
    if (!cfg.postgresUrl) throw new Error("mail index: backend postgres but no postgresUrl configured");
    const { PgMailStore } = await import("./pg-store.js");
    const store = new PgMailStore(cfg);
    try { await store.init(); } catch (e) { await store.close().catch(() => undefined); throw e; }
    return store;
  }
  const { SqliteMailStore } = await import("./sqlite-store.js");
  const store = new SqliteMailStore(cfg.sqliteFile ?? defaultMailConfig().sqliteFile!, cfg.embedder.dim);
  await store.init();
  return store;
}
