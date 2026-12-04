/**
 * storage-setup.ts — installer step "Mail index storage".
 * Pure flow with injected dependencies (prompt, command runner, connection
 * test, fs) so tests can simulate every path without Docker or a database.
 */

import { randomBytes } from "node:crypto";
import type { MailIndexConfig } from "./types.js";

export const DOCKER_CONTAINER = "devon-mail-pg";
export const DOCKER_VOLUME = "devon-mail-pg-data";
export const DOCKER_IMAGE = "pgvector/pgvector:pg17";
export const DEFAULT_PG_PORT = 5433;
export const HEALTH_TIMEOUT_MS = 60_000;

export interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface StorageSetupDeps {
  say(line: string): void;
  /** numbered menu; returns the 0-based choice (default = options[defaultIdx]) */
  choose(question: string, options: string[], defaultIdx: number): Promise<number>;
  ask(question: string, def: string): Promise<string>;
  confirm(question: string, def: boolean): Promise<boolean>;
  runCommand(cmd: string, args: string[], opts?: { env?: Record<string, string> }): Promise<CmdResult>;
  /** true when a Postgres at `url` answers */
  connectTest(url: string): Promise<boolean>;
  /** open the store (creates the schema) and close it again */
  initSchema(cfg: MailIndexConfig): Promise<void>;
  findFreePort(start: number): Promise<number>;
  /** existing Devon config (defaults when none) */
  loadConfig(): MailIndexConfig;
  saveConfig(cfg: MailIndexConfig): void;
  /** PAI postgres connection string, when PAI is installed */
  readPaiUrl(): string | undefined;
  now(): number;
  sleep(ms: number): Promise<void>;
  randomPassword(): string;
}

export interface StorageSetupOptions {
  mailStorage?: "sqlite" | "postgres";
  mailPgUrl?: string;
  yes?: boolean;
}

/** postgresql URL with the password masked — never shows the password. */
export function maskUrl(url: string): string {
  return url.replace(/(:\/\/[^:/@]*):[^@]*@/, "$1:***@");
}

export function randomPassword(len = 24): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

/** Extract postgres.connectionString from PAI's config text (yaml or json). */
export function parsePaiUrl(text: string, isJson: boolean): string | undefined {
  if (isJson) {
    try {
      const j = JSON.parse(text) as { postgres?: { connectionString?: string } };
      return j.postgres?.connectionString || undefined;
    } catch {
      return undefined;
    }
  }
  const m = /^\s*connectionString:\s*["']?([^\s"']+)["']?/m.exec(text);
  return m?.[1];
}

async function dockerAvailable(d: StorageSetupDeps): Promise<boolean> {
  try {
    const v = await d.runCommand("docker", ["--version"]);
    if (v.code !== 0) return false;
    const i = await d.runCommand("docker", ["info", "--format", "{{.ServerVersion}}"]);
    return i.code === 0;
  } catch {
    return false;
  }
}

function urlFor(password: string, port: number): string {
  return `postgresql://devon:${encodeURIComponent(password)}@127.0.0.1:${port}/devon`;
}

/** Create or reuse the docker container; returns its URL or undefined on failure. Never deletes anything. */
async function dockerPostgres(d: StorageSetupDeps): Promise<string | undefined> {
  const ls = await d.runCommand("docker", [
    "ps", "-a", "--filter", `name=^/${DOCKER_CONTAINER}$`, "--format", "{{.Names}}|{{.Status}}",
  ]);
  const row = ls.stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith(`${DOCKER_CONTAINER}|`));
  let url: string | undefined;

  if (row) {
    d.say(`  Container ${DOCKER_CONTAINER} already exists — reusing it.`);
    if (!/\bUp\b/.test(row)) {
      d.say(`  Starting ${DOCKER_CONTAINER}...`);
      const st = await d.runCommand("docker", ["start", DOCKER_CONTAINER]);
      if (st.code !== 0) { d.say(`  Could not start the container: ${st.stderr.trim()}`); return undefined; }
    }
    const cfg = d.loadConfig();
    if (cfg.dockerContainer === DOCKER_CONTAINER && cfg.postgresUrl) {
      url = cfg.postgresUrl;
    } else {
      const env = await d.runCommand("docker", [
        "inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", DOCKER_CONTAINER,
      ]);
      const pw = /^POSTGRES_PASSWORD=(.*)$/m.exec(env.stdout)?.[1];
      const pt = await d.runCommand("docker", ["port", DOCKER_CONTAINER, "5432/tcp"]);
      const port = /:(\d+)\s*$/m.exec(pt.stdout)?.[1];
      if (!pw || !port) { d.say("  Could not read the existing container's settings."); return undefined; }
      url = urlFor(pw, Number(port));
    }
  } else {
    const port = await d.findFreePort(DEFAULT_PG_PORT);
    const password = d.randomPassword();
    d.say(`  Creating ${DOCKER_CONTAINER} (${DOCKER_IMAGE}) on 127.0.0.1:${port}...`);
    const run = await d.runCommand(
      "docker",
      [
        "run", "-d", "--name", DOCKER_CONTAINER,
        "-e", "POSTGRES_PASSWORD", "-e", "POSTGRES_USER=devon", "-e", "POSTGRES_DB=devon",
        "-v", `${DOCKER_VOLUME}:/var/lib/postgresql/data`,
        "-p", `127.0.0.1:${port}:5432`,
        "--restart", "unless-stopped",
        DOCKER_IMAGE,
      ],
      { env: { POSTGRES_PASSWORD: password } },
    );
    if (run.code !== 0) { d.say(`  docker run failed: ${run.stderr.trim()}`); return undefined; }
    url = urlFor(password, port);
  }

  // wait for health
  d.say("  Waiting for Postgres to become ready (up to 60 s)...");
  const start = d.now();
  for (;;) {
    const r = await d.runCommand("docker", ["exec", DOCKER_CONTAINER, "pg_isready", "-U", "devon", "-d", "devon"]);
    if (r.code === 0) break;
    if (d.now() - start >= HEALTH_TIMEOUT_MS) { d.say("  Postgres did not become ready within 60 s."); return undefined; }
    await d.sleep(1000);
  }
  const ext = await d.runCommand("docker", [
    "exec", DOCKER_CONTAINER, "psql", "-U", "devon", "-d", "devon", "-c", "CREATE EXTENSION IF NOT EXISTS vector",
  ]);
  if (ext.code !== 0) { d.say(`  CREATE EXTENSION vector failed: ${ext.stderr.trim()}`); return undefined; }
  d.say("  pgvector extension enabled.");
  return url;
}

async function existingUrl(d: StorageSetupDeps, opts: StorageSetupOptions): Promise<string | undefined> {
  if (opts.mailPgUrl) return opts.mailPgUrl;
  const pai = d.readPaiUrl();
  if (pai && (await d.confirm(`Use PAI's database? (${maskUrl(pai)})`, true))) return pai;
  const url = (await d.ask("Connection URL (" + ["postgresql", "//USER:PASSWORD@HOST:5432/DB"].join(":") + ")", "")).trim();
  return url || undefined;
}

export async function setupMailStorage(d: StorageSetupDeps, opts: StorageSetupOptions = {}): Promise<MailIndexConfig> {
  d.say("");
  d.say("Step 4: Mail index storage");
  d.say("---------------------------");
  const base = d.loadConfig();
  const unattended = !!(opts.yes || opts.mailStorage || opts.mailPgUrl);

  let want: "sqlite" | "postgres";
  if (opts.mailStorage) want = opts.mailStorage;
  else if (opts.mailPgUrl) want = "postgres";
  else if (opts.yes) want = "sqlite";
  else {
    const i = await d.choose(
      "Where should Devon keep its mail index?",
      ["SQLite file — nothing to install (default)", "Postgres (pgvector) — best for large archives"],
      0,
    );
    want = i === 1 ? "postgres" : "sqlite";
  }

  let cfg: MailIndexConfig = { ...base, backend: "sqlite" };

  if (want === "postgres") {
    let url: string | undefined;
    let container: string | undefined;
    if (opts.mailPgUrl) {
      url = opts.mailPgUrl;
    } else {
      let mode: "docker" | "url" = "url";
      const docker = await dockerAvailable(d);
      if (!docker) {
        d.say("Docker not found.");
      } else if (unattended) {
        mode = "docker";
      } else {
        const i = await d.choose(
          "Postgres setup",
          ["(a) Use an existing database — connection URL", "(b) Set one up for me with Docker"],
          1,
        );
        mode = i === 1 ? "docker" : "url";
      }
      if (mode === "docker") {
        url = await dockerPostgres(d);
        if (url) container = DOCKER_CONTAINER;
        else d.say("Docker setup failed — falling back.");
      }
      if (!url && !unattended) {
        if (!docker || mode === "docker") {
          const i = await d.choose(
            "Fall back to",
            ["SQLite file — nothing to install (default)", "(a) Use an existing database — connection URL"],
            0,
          );
          if (i === 1) url = await existingUrl(d, opts);
        } else {
          url = await existingUrl(d, opts);
        }
      }
    }
    if (url) {
      const ok = await d.connectTest(url);
      d.say(ok ? `  Connection to ${maskUrl(url)} OK.` : `  Connection to ${maskUrl(url)} failed.`);
      if (ok) {
        cfg = { ...base, backend: "postgres", postgresUrl: url, postgresSchema: base.postgresSchema ?? "devon" };
        if (container) cfg.dockerContainer = container;
        else delete cfg.dockerContainer;
      } else if (opts.mailPgUrl) {
        // explicit URL: keep it, the user can fix the server later
        cfg = { ...base, backend: "postgres", postgresUrl: url, postgresSchema: base.postgresSchema ?? "devon" };
        d.say("  Saved anyway — start the server and re-run `devon setup` to verify.");
      }
    }
    if (cfg.backend === "sqlite") d.say("Using SQLite.");
  }

  // embedder
  if (!unattended) {
    const url = (await d.ask("Ollama URL", base.embedder.url)).trim() || base.embedder.url;
    const model = (await d.ask("Embedding model", base.embedder.model)).trim() || base.embedder.model;
    cfg.embedder = { ...base.embedder, url, model };
  }

  d.saveConfig(cfg);
  try {
    await d.initSchema(cfg);
    d.say(cfg.backend === "postgres"
      ? `  Mail index ready: Postgres ${maskUrl(cfg.postgresUrl ?? "")}`
      : "  Mail index ready: SQLite file.");
  } catch (err) {
    d.say(`  Could not initialise the index now (${err instanceof Error ? err.message : String(err)}); it will be created on first use.`);
  }
  return cfg;
}
