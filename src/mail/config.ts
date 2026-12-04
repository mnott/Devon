// STAND-IN for package A (not committed)
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MailIndexConfig, MailStore } from "./types.js";
const home = () => process.env.DEVON_HOME ?? join(homedir(), ".devon");
export function loadMailConfig(): MailIndexConfig {
  const def: MailIndexConfig = { backend: "sqlite", embedder: { url: "http://127.0.0.1:11434", model: "snowflake-arctic-embed2", dim: 1024 } };
  const f = join(home(), "config.json");
  if (!existsSync(f)) return def;
  const j = JSON.parse(readFileSync(f, "utf-8")) as { mailIndex?: Partial<MailIndexConfig> };
  return { ...def, ...(j.mailIndex ?? {}) } as MailIndexConfig;
}
export function saveMailConfig(cfg: MailIndexConfig): void {
  mkdirSync(home(), { recursive: true });
  const f = join(home(), "config.json");
  const j = existsSync(f) ? JSON.parse(readFileSync(f, "utf-8")) : {};
  j.mailIndex = cfg;
  writeFileSync(f, JSON.stringify(j, null, 2), { mode: 0o600 });
  chmodSync(f, 0o600);
}
export async function openStore(_cfg?: MailIndexConfig): Promise<MailStore> { throw new Error("stand-in"); }
