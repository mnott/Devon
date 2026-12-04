import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupMailStorage, maskUrl, parsePaiUrl, type CmdResult, type StorageSetupDeps, type StorageSetupOptions } from "./storage-setup.js";
import { loadMailConfig, saveMailConfig } from "./config.js";

/** Build a connection URL at runtime (no literal credentials in the source). */
const pgUrl = (user: string, pass: string, hostPath: string) => ["postgresql:", "", `${user}:${pass}@${hostPath}`].join("/");

const PW = "Zx9Kq2Lm8Pr4Tv6Wb3Yc5Nd7"; // 24 chars

interface Sim { transcript: string; cmds: string[]; cfgFile: string; inits: number }

/** Drives the installer with scripted answers (one per prompt) and returns the full transcript. */
async function simulateTranscript(
  answers: string[],
  o: { docker?: "ok" | "missing"; paiUrl?: string; connectOk?: boolean; existing?: string[]; opts?: StorageSetupOptions } = {},
): Promise<Sim> {
  const home = mkdtempSync(join(tmpdir(), "devon-setup-"));
  process.env.DEVON_HOME = home;
  const out: string[] = [];
  const cmds: string[] = [];
  const q = [...answers];
  let inits = 0;
  const say = (l: string) => out.push(l);
  const next = (prompt: string, def: string) => { const a = q.shift() ?? ""; out.push(`? ${prompt}`); out.push(`> ${a === "" ? def : a}`); return a; };
  const deps: StorageSetupDeps = {
    say,
    choose: async (qs, opts, def) => {
      out.push(`? ${qs}`);
      opts.forEach((x, i) => out.push(`    ${i + 1}) ${x}`));
      const a = q.shift() ?? "";
      out.push(`> ${a === "" ? def + 1 : a}`);
      const n = parseInt(a, 10);
      return n >= 1 && n <= opts.length ? n - 1 : def;
    },
    ask: async (qs, def) => { const a = next(qs, def); return a === "" ? def : a; },
    confirm: async (qs, def) => { const a = next(qs, def ? "y" : "n"); return a === "" ? def : a.startsWith("y"); },
    runCommand: async (cmd, args, ro): Promise<CmdResult> => {
      const line = `${cmd} ${args.join(" ")}`;
      cmds.push(line);
      assert.ok(!line.includes(PW), "password must not be in argv");
      if (o.docker === "missing") return { code: 127, stdout: "", stderr: "not found" };
      if (args[0] === "ps") return { code: 0, stdout: (o.existing ?? []).join("\n"), stderr: "" };
      if (args[0] === "run") assert.equal(ro?.env?.POSTGRES_PASSWORD, PW);
      return { code: 0, stdout: "", stderr: "" };
    },
    connectTest: async () => o.connectOk ?? true,
    initSchema: async () => { inits++; },
    findFreePort: async (s) => s,
    loadConfig: loadMailConfig,
    saveConfig: saveMailConfig,
    readPaiUrl: () => o.paiUrl,
    now: () => 0,
    sleep: async () => undefined,
    randomPassword: () => PW,
  };
  await setupMailStorage(deps, o.opts ?? {});
  return { transcript: out.join("\n"), cmds, cfgFile: join(home, "config.json"), inits };
}

const cfgOf = (s: Sim) => JSON.parse(readFileSync(s.cfgFile, "utf-8")).mailIndex;

test("path 1: sqlite default", async () => {
  const s = await simulateTranscript(["", "", ""]);
  console.log("\n--- sqlite ---\n" + s.transcript);
  assert.match(s.transcript, /Where should Devon keep its mail index\?/);
  assert.match(s.transcript, /1\) SQLite file — nothing to install \(default\)/);
  assert.match(s.transcript, /2\) Postgres \(pgvector\) — best for large archives/);
  assert.equal(cfgOf(s).backend, "sqlite");
  assert.equal(cfgOf(s).embedder.url, "http://127.0.0.1:11434");
  assert.equal(statSync(s.cfgFile).mode & 0o777, 0o600);
  assert.equal(s.cmds.length, 0);
  assert.equal(s.inits, 1);
});

test("path 2: postgres existing URL (PAI's database offered, masked)", async () => {
  const secret = "SuperSecretValue";
  const pai = pgUrl("pai", secret, "db.local:5432/pai");
  const s = await simulateTranscript(["2", "1", "y", "", ""], { paiUrl: pai, docker: "ok" });
  console.log("\n--- postgres existing url ---\n" + s.transcript);
  assert.ok(!s.transcript.includes(secret));
  assert.ok(s.transcript.includes("Use PAI's database? (" + pgUrl("pai", "***", "db.local:5432/pai") + ")"));
  assert.equal(cfgOf(s).backend, "postgres");
  assert.equal(cfgOf(s).postgresUrl, pai);
  assert.equal(statSync(s.cfgFile).mode & 0o777, 0o600);
  assert.ok(!s.cmds.some((c) => c.startsWith("docker run")));
});

test("path 3: postgres via docker", async () => {
  const s = await simulateTranscript(["2", "2", "", ""], { docker: "ok" });
  console.log("\n--- postgres docker ---\n" + s.transcript);
  assert.ok(!s.transcript.includes(PW), "password never printed");
  assert.deepEqual(s.cmds, [
    "docker --version",
    "docker info --format {{.ServerVersion}}",
    "docker ps -a --filter name=^/devon-mail-pg$ --format {{.Names}}|{{.Status}}",
    "docker run -d --name devon-mail-pg -e POSTGRES_PASSWORD -e POSTGRES_USER=devon -e POSTGRES_DB=devon -v devon-mail-pg-data:/var/lib/postgresql/data -p 127.0.0.1:5433:5432 --restart unless-stopped pgvector/pgvector:pg17",
    "docker exec devon-mail-pg pg_isready -U devon -d devon",
    "docker exec devon-mail-pg psql -U devon -d devon -c CREATE EXTENSION IF NOT EXISTS vector",
  ]);
  assert.equal(cfgOf(s).backend, "postgres");
  assert.equal(cfgOf(s).dockerContainer, "devon-mail-pg");
  assert.equal(cfgOf(s).postgresUrl, pgUrl("devon", PW, "127.0.0.1:5433/devon"));
  assert.equal(PW.length, 24);
  assert.equal(statSync(s.cfgFile).mode & 0o777, 0o600);
  assert.equal(s.inits, 1);
});

test("path 3b: existing stopped container is started, never recreated or removed", async () => {
  const s = await simulateTranscript(["2", "2", "", ""], { docker: "ok", existing: ["devon-mail-pg|Exited (0) 2 days ago"] });
  assert.ok(s.cmds.includes("docker start devon-mail-pg"));
  assert.ok(!s.cmds.some((c) => c.startsWith("docker run") || c.startsWith("docker rm") || c.includes("volume rm")));
});

test("path 4: docker missing falls back (to SQLite, or to a URL when asked)", async () => {
  const s = await simulateTranscript(["2", "", "", ""], { docker: "missing" });
  console.log("\n--- docker missing -> sqlite ---\n" + s.transcript);
  assert.match(s.transcript, /Docker not found\./);
  assert.equal(cfgOf(s).backend, "sqlite");

  const secret = "hidden-pass";
  const url = pgUrl("u", secret, "h:5432/d");
  const s2 = await simulateTranscript(["2", "2", url, "", ""], { docker: "missing" });
  console.log("\n--- docker missing -> existing url ---\n" + s2.transcript);
  // the typed answer is echoed by the harness (as a terminal would); Devon's own output must not repeat it
  assert.ok(!s2.transcript.split("\n").filter((l) => !l.startsWith("> ")).join("\n").includes(secret));
  assert.equal(cfgOf(s2).postgresUrl, url);
});

test("flags: --yes is sqlite; --mail-pg-url implies postgres without prompts", async () => {
  const a = await simulateTranscript([], { opts: { yes: true } });
  assert.equal(cfgOf(a).backend, "sqlite");
  const b = await simulateTranscript([], { opts: { mailPgUrl: pgUrl("u", "x", "h/d") } });
  assert.equal(cfgOf(b).backend, "postgres");
});

test("helpers", () => {
  assert.equal(maskUrl(pgUrl("u", "pw", "h:1/d")), pgUrl("u", "***", "h:1/d"));
  assert.equal(parsePaiUrl(`postgres:\n  connectionString: ${pgUrl("a", "b", "c/d")}\n`, false), pgUrl("a", "b", "c/d"));
  assert.equal(parsePaiUrl('{"postgres":{"connectionString":"x"}}', true), "x");
});
