/** Real dependencies for the installer storage step (docker, pg, fs). */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadMailConfig, saveMailConfig, openStore } from "./config.js";
import { parsePaiUrl, randomPassword, type CmdResult, type StorageSetupDeps } from "./storage-setup.js";

function run(cmd: string, args: string[], opts?: { env?: Record<string, string> }): Promise<CmdResult> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...opts?.env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    p.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    p.on("error", (e) => resolve({ code: 127, stdout, stderr: String(e) }));
    p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

export function readPaiUrlFromDisk(): string | undefined {
  const dir = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "pai");
  for (const [f, json] of [["config.yaml", false], ["config.json", true]] as const) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    const url = parsePaiUrl(readFileSync(p, "utf-8"), json);
    if (url) return url;
  }
  return undefined;
}

export async function testPostgres(url: string): Promise<boolean> {
  const { default: pg } = await import("pg");
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    await c.connect();
    await c.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => undefined);
  }
}

export function realStorageDeps(io: Pick<StorageSetupDeps, "say" | "choose" | "ask" | "confirm">): StorageSetupDeps {
  return {
    ...io,
    runCommand: run,
    connectTest: testPostgres,
    initSchema: async (cfg) => {
      const store = await openStore(cfg);
      await store.close();
    },
    findFreePort: async (start) => {
      for (let p = start; p < start + 100; p++) if (await portFree(p)) return p;
      throw new Error("no free port");
    },
    loadConfig: loadMailConfig,
    saveConfig: saveMailConfig,
    readPaiUrl: readPaiUrlFromDisk,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    randomPassword: () => randomPassword(24),
  };
}
