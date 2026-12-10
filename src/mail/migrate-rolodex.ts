/**
 * migrate-rolodex.ts — copy rolodex's mail index into Devon's store.
 * `devon mail-migrate --from <pg url> [--from-schema rolodex] [--execute]`
 * Dry-run by default: prints counts and what would happen, writes nothing.
 * mail_person (rolodex graph) is never copied.
 */

import { resolveDbName } from "./common.js";
import type { MailChunkInput, MailIndexConfig, MailKind, MailRecord, MailStore } from "./types.js";

export interface SourceCounts {
  mails: number;
  byKind: Record<string, number>;
  chunks: number;
  chunksWithEmb: number;
  chunksWithoutEmb: number;
  /** model -> number of chunks carrying a vector */
  models: Record<string, number>;
  bodies: number;
  attachments: number;
  syncRuns: number;
}

export type AuxTable = "mail_body" | "mail_attachment" | "mail_sync_run";
export type AuxRow = Record<string, unknown>;

/** Read side of a rolodex index (Postgres in production, fake in tests). */
export interface RolodexSource {
  counts(): Promise<SourceCounts>;
  /** keyset page of mails after id, with their chunks (vectors parsed, models as stored) */
  page(afterId: string, limit: number): Promise<{ mails: MailRecord[]; chunks: MailChunkInput[] }>;
  /** rows of mail_body / mail_attachment of the given mails; mail_sync_run: all rows when mailIds is empty */
  aux(table: AuxTable, mailIds: string[]): Promise<AuxRow[]>;
  close(): Promise<void>;
}

/** Optional capability of a target store to take the tables MailStore has no API for. */
export interface AuxCapable {
  importRows(table: AuxTable, rows: AuxRow[]): Promise<void>;
}

export interface MigrateOptions {
  execute: boolean;
  keepVectors: boolean;
  batch: number;
  configuredModel: string;
}

export interface MigrateReport {
  mode: "dry-run" | "executed";
  counts: SourceCounts;
  /** mails copied (execute) */
  mailsCopied: number;
  chunksCopied: number;
  /** chunks copied with their vector */
  vectorsKept: number;
  /** chunks copied as text only, to be re-embedded */
  needReembed: number;
  skippedAux: AuxTable[];
  lines: string[];
}

export const STATE_KEY = "migrate-rolodex:last-id";

export function vectorsKeepable(model: string, o: Pick<MigrateOptions, "keepVectors" | "configuredModel">): boolean {
  return o.keepVectors || model === o.configuredModel;
}

/** Plan numbers for the dry-run: how many vectors survive the model rule. */
export function planVectors(c: SourceCounts, o: Pick<MigrateOptions, "keepVectors" | "configuredModel">): { keep: number; reembed: number } {
  let keep = 0;
  for (const [model, n] of Object.entries(c.models)) if (vectorsKeepable(model, o)) keep += n;
  return { keep, reembed: c.chunks - keep };
}

function fmt(c: SourceCounts, p: { keep: number; reembed: number }, o: MigrateOptions): string[] {
  const kinds = Object.entries(c.byKind).map(([k, n]) => `${k}=${n}`).join(", ") || "-";
  const models = Object.entries(c.models).map(([m, n]) => `${m || "(none)"}=${n}`).join(", ") || "-";
  return [
    `mail:            ${c.mails} rows (kinds: ${kinds})`,
    `mail_chunk:      ${c.chunks} rows, ${c.chunksWithEmb} with vector, ${c.chunksWithoutEmb} without`,
    `models:          ${models}`,
    `mail_body:       ${c.bodies} rows`,
    `mail_attachment: ${c.attachments} rows`,
    `mail_sync_run:   ${c.syncRuns} rows`,
    `mail_person:     not copied (rolodex graph)`,
    `vectors:         ${p.keep} kept (model ${o.keepVectors ? "any (--keep-vectors)" : o.configuredModel}), ${p.reembed} text-only, need re-embedding`,
  ];
}

/** Generic path: source reader -> MailStore.importPage (Postgres->SQLite, Postgres->other Postgres). */
export async function migrate(src: RolodexSource, target: MailStore | undefined, o: MigrateOptions): Promise<MigrateReport> {
  const counts = await src.counts();
  const plan = planVectors(counts, o);
  const report: MigrateReport = {
    mode: o.execute ? "executed" : "dry-run",
    counts, mailsCopied: 0, chunksCopied: 0, vectorsKept: 0, needReembed: 0, skippedAux: [], lines: fmt(counts, plan, o),
  };
  if (!o.execute || !target) {
    report.lines.push(`DRY-RUN: nothing written. Would copy ${counts.mails} mails and ${counts.chunks} chunks into ${target ? target.location() : "the Devon store"} in batches of ${o.batch}; re-run with --execute.`);
    return report;
  }

  const aux: AuxCapable | undefined = typeof (target as unknown as AuxCapable).importRows === "function" ? (target as unknown as AuxCapable) : undefined;
  let after = (await target.getState(STATE_KEY)) ?? "";
  if (after) report.lines.push(`resuming after mail id ${after}`);
  for (;;) {
    const page = await src.page(after, o.batch);
    if (page.mails.length === 0) break;
    const chunks = page.chunks.map((c): MailChunkInput => {
      const keep = c.vec !== null && vectorsKeepable(c.model, o);
      if (keep) report.vectorsKept++;
      else report.needReembed++;
      return keep ? c : { ...c, vec: null, model: "" };
    });
    await target.importPage({ mails: page.mails, chunks });
    if (aux) {
      const ids = page.mails.map((m) => m.id);
      for (const t of ["mail_body", "mail_attachment"] as const) await aux.importRows(t, await src.aux(t, ids));
    }
    report.mailsCopied += page.mails.length;
    report.chunksCopied += chunks.length;
    after = page.mails[page.mails.length - 1].id;
    await target.setState(STATE_KEY, after);
  }
  if (aux) await aux.importRows("mail_sync_run", await src.aux("mail_sync_run", []));
  else report.skippedAux = ["mail_body", "mail_attachment", "mail_sync_run"];
  if (report.skippedAux.length) report.lines.push(`note: ${report.skippedAux.join(", ")} not copied (the target store has no API for them)`);
  report.lines.push(`copied ${report.mailsCopied} mails, ${report.chunksCopied} chunks (${report.vectorsKept} with vector, ${report.needReembed} need re-embedding)`);
  return report;
}

// ---------------------------------------------------------------------------
// Postgres source
// ---------------------------------------------------------------------------

/** Minimal query interface (pg Client in production, fake in tests). */
export interface Db {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

export function safeIdent(s: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) throw new Error(`invalid schema name: ${s}`);
  return s;
}

/** "[0.1,0.2]" (halfvec/vec text) -> Float32Array; null when empty/invalid. */
export function parseVector(text: unknown): Float32Array | null {
  if (typeof text !== "string" || !text.startsWith("[")) return null;
  try {
    const a = JSON.parse(text) as unknown;
    if (!Array.isArray(a) || a.length === 0) return null;
    return Float32Array.from(a as number[]);
  } catch {
    return null;
  }
}

function arr(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  try { const a = JSON.parse(String(v ?? "[]")) as unknown; return Array.isArray(a) ? a.map(String) : []; } catch { return []; }
}

function toRecord(r: Record<string, unknown>): MailRecord {
  return {
    id: String(r.id), db: resolveDbName(String(r.db ?? ""), String(r.dt_database ?? "")), dtUuid: String(r.dt_uuid ?? ""), date: String(r.date ?? ""),
    subject: String(r.subject ?? ""), fromAddr: String(r.from_addr ?? ""), fromName: String(r.from_name ?? ""),
    to: arr(r.to_json), cc: arr(r.cc_json), threadId: String(r.thread_id ?? ""), kind: String(r.kind ?? "") as MailKind,
  };
}

export class PgRolodexSource implements RolodexSource {
  private hasEmb: boolean | undefined;
  readonly s: string;
  constructor(private db: Db, schema: string) { this.s = safeIdent(schema); }

  private async emb(): Promise<boolean> {
    if (this.hasEmb === undefined) {
      const r = await this.db.query(
        "SELECT 1 AS x FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'mail_chunk' AND column_name = 'emb'", [this.s]);
      this.hasEmb = r.rows.length > 0;
    }
    return this.hasEmb;
  }

  private async count(table: string): Promise<number> {
    try { return Number((await this.db.query(`SELECT count(*) AS n FROM ${this.s}.${table}`)).rows[0]?.n ?? 0); } catch { return 0; }
  }

  async counts(): Promise<SourceCounts> {
    const s = this.s;
    const kinds = await this.db.query(`SELECT kind, count(*) AS n FROM ${s}.mail GROUP BY kind`);
    const byKind: Record<string, number> = {};
    for (const r of kinds.rows) byKind[String(r.kind)] = Number(r.n);
    const hasVec = (await this.emb()) ? "(emb IS NOT NULL OR vec <> '')" : "vec <> ''";
    const c = (await this.db.query(`SELECT count(*) AS n, count(*) FILTER (WHERE ${hasVec}) AS e FROM ${s}.mail_chunk`)).rows[0] ?? {};
    const mrows = await this.db.query(`SELECT model, count(*) AS n FROM ${s}.mail_chunk WHERE ${hasVec} GROUP BY model`);
    const models: Record<string, number> = {};
    for (const r of mrows.rows) models[String(r.model ?? "")] = Number(r.n);
    const chunks = Number(c.n ?? 0), withEmb = Number(c.e ?? 0);
    return {
      mails: Object.values(byKind).reduce((a, b) => a + b, 0), byKind,
      chunks, chunksWithEmb: withEmb, chunksWithoutEmb: chunks - withEmb, models,
      bodies: await this.count("mail_body"), attachments: await this.count("mail_attachment"), syncRuns: await this.count("mail_sync_run"),
    };
  }

  async page(afterId: string, limit: number): Promise<{ mails: MailRecord[]; chunks: MailChunkInput[] }> {
    const s = this.s;
    const m = await this.db.query(`SELECT * FROM ${s}.mail WHERE id > $1 ORDER BY id LIMIT $2`, [afterId, limit]);
    const mails = m.rows.map(toRecord);
    if (!mails.length) return { mails, chunks: [] };
    const embCol = (await this.emb()) ? "emb::text AS emb_text" : "NULL AS emb_text";
    const c = await this.db.query(
      `SELECT mail_id, seq, text, source, model, vec, ${embCol} FROM ${s}.mail_chunk WHERE mail_id = ANY($1) ORDER BY mail_id, seq`,
      [mails.map((x) => x.id)]);
    const chunks = c.rows.map((r): MailChunkInput => {
      const vec = parseVector(r.emb_text) ?? parseVector(r.vec);
      return { mailId: String(r.mail_id), seq: Number(r.seq), text: String(r.text ?? ""), source: String(r.source ?? "body"), vec, model: vec ? String(r.model ?? "") : "" };
    });
    return { mails, chunks };
  }

  async aux(table: AuxTable, mailIds: string[]): Promise<AuxRow[]> {
    if (table === "mail_sync_run") return (await this.db.query(`SELECT * FROM ${this.s}.mail_sync_run`)).rows;
    return (await this.db.query(`SELECT * FROM ${this.s}.${table} WHERE mail_id = ANY($1)`, [mailIds])).rows;
  }

  close(): Promise<void> { return this.db.end(); }
}

// ---------------------------------------------------------------------------
// Same server: INSERT ... SELECT between schemas
// ---------------------------------------------------------------------------

export function sameServer(a: string, b: string): boolean {
  try {
    const x = new URL(a), y = new URL(b);
    return x.hostname === y.hostname && (x.port || "5432") === (y.port || "5432") && x.pathname === y.pathname;
  } catch {
    return false;
  }
}

const MAIL_COLS = ["id", "db", "dt_uuid", "date", "added", "subject", "from_addr", "from_name", "to_json", "cc_json", "in_reply_to", "thread_id", "size", "kind", "dt_location", "dt_tags", "dt_label", "dt_flagged", "dt_database", "dt_meta_at", "dt_path"];
const BODY_COLS = ["mail_id", "text_clean", "quoted_stripped", "lang", "body_hash", "embedded_at"];
const ATT_COLS = ["mail_id", "seq", "filename", "mime", "size", "content_hash", "text_extracted_at"];
const RUN_COLS = ["id", "started_at", "finished_at", "pid", "host", "heartbeat_at"];

/** db column of the copy: rolodex hex shards ("3f") are replaced by dt_database when that holds the real name */
const DB_NAME_SQL = "CASE WHEN db ~* '^[0-9a-f]{1,2}$' AND dt_database <> '' AND dt_database !~* '^[0-9a-f]{1,2}$' THEN dt_database ELSE db END";

export interface SqlCopyResult { mails: number; chunks: number; }

/**
 * Copy between two schemas of one database with INSERT ... SELECT in keyset
 * batches over mail ids (chunks/bodies/attachments follow their mails).
 * Resumable through `state` (getState/setState of the target store). Idempotent: ON CONFLICT DO NOTHING.
 */
export async function copyBySql(
  db: Db, from: string, to: string, o: MigrateOptions, hasEmb: boolean,
  state: { get(): Promise<string | undefined>; set(v: string): Promise<void> },
  log: (l: string) => void = () => undefined,
): Promise<SqlCopyResult> {
  const f = safeIdent(from), t = safeIdent(to);
  const list = (cols: string[], p = "") => cols.map((c) => p + c).join(", ");
  let after = (await state.get()) ?? "";
  let mails = 0, chunks = 0;
  if (after) log(`resuming after mail id ${after}`);
  for (;;) {
    const hi = (await db.query(`SELECT max(id) AS hi FROM (SELECT id FROM ${f}.mail WHERE id > $1 ORDER BY id LIMIT $2) b`, [after, o.batch])).rows[0]?.hi;
    if (hi === null || hi === undefined) break;
    const range = [after, String(hi)];
    const m = await db.query(
      `INSERT INTO ${t}.mail (${list(MAIL_COLS)}) SELECT ${list(MAIL_COLS.map((c) => (c === "db" ? DB_NAME_SQL : c)))} FROM ${f}.mail WHERE id > $1 AND id <= $2 ON CONFLICT (id) DO NOTHING`, range);
    mails += (m as unknown as { rowCount?: number }).rowCount ?? 0;
    // vectors only for the configured model (or all with --keep-vectors); others copied as text
    const keep = "($3::boolean OR model = $4)";
    const embSel = hasEmb ? `, CASE WHEN ${keep} THEN emb ELSE NULL END` : "";
    const embCol = hasEmb ? ", emb" : "";
    const c = await db.query(
      `INSERT INTO ${t}.mail_chunk (mail_id, seq, text, vec, model, source${embCol})
       SELECT mail_id, seq, text, CASE WHEN ${keep} THEN vec ELSE '' END, CASE WHEN ${keep} THEN model ELSE '' END, source${embSel}
       FROM ${f}.mail_chunk WHERE mail_id > $1 AND mail_id <= $2 ON CONFLICT (mail_id, seq) DO NOTHING`,
      [...range, o.keepVectors, o.configuredModel]);
    chunks += (c as unknown as { rowCount?: number }).rowCount ?? 0;
    await db.query(`INSERT INTO ${t}.mail_body (${list(BODY_COLS)}) SELECT ${list(BODY_COLS)} FROM ${f}.mail_body WHERE mail_id > $1 AND mail_id <= $2 ON CONFLICT (mail_id) DO NOTHING`, range);
    await db.query(`INSERT INTO ${t}.mail_attachment (${list(ATT_COLS)}) SELECT ${list(ATT_COLS)} FROM ${f}.mail_attachment WHERE mail_id > $1 AND mail_id <= $2 ON CONFLICT (mail_id, seq) DO NOTHING`, range);
    after = String(hi);
    await state.set(after);
  }
  await db.query(`INSERT INTO ${t}.mail_sync_run (${list(RUN_COLS)}) SELECT ${list(RUN_COLS)} FROM ${f}.mail_sync_run ON CONFLICT (id) DO NOTHING`);
  return { mails, chunks };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface CliArgs {
  from?: string;
  fromSchema: string;
  execute: boolean;
  keepVectors: boolean;
  batch: number;
}

export function parseArgs(argv: string[]): CliArgs {
  const a: CliArgs = { fromSchema: "rolodex", execute: false, keepVectors: false, batch: 500 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--from") a.from = argv[++i];
    else if (k === "--from-schema") a.fromSchema = argv[++i] ?? "rolodex";
    else if (k === "--execute") a.execute = true;
    else if (k === "--dry-run") a.execute = false;
    else if (k === "--keep-vectors") a.keepVectors = true;
    else if (k === "--batch") a.batch = Math.max(1, parseInt(argv[++i] ?? "500", 10) || 500);
  }
  return a;
}

export async function runMigrateCli(argv: string[], out: (l: string) => void = (l) => process.stdout.write(l + "\n")): Promise<number> {
  const args = parseArgs(argv);
  if (!args.from) {
    out("Usage: devon mail-migrate --from <rolodex postgres url> [--from-schema rolodex] [--dry-run (default)] [--execute] [--keep-vectors] [--batch N]");
    return 1;
  }
  const { loadMailConfig, openStore } = await import("./config.js");
  const cfg: MailIndexConfig = loadMailConfig();
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: args.from });
  await client.connect();
  const db: Db = client as unknown as Db;
  const opts: MigrateOptions = { execute: args.execute, keepVectors: args.keepVectors, batch: args.batch, configuredModel: cfg.embedder.model };
  const src = new PgRolodexSource(db, args.fromSchema);
  try {
    if (!args.execute) {
      const r = await migrate(src, undefined, opts);
      out(`Source: ${args.fromSchema} @ postgres; target: ${cfg.backend}`);
      r.lines.forEach(out);
      return 0;
    }
    const store = await openStore(cfg);
    try {
      if (cfg.backend === "postgres" && cfg.postgresUrl && sameServer(args.from, cfg.postgresUrl)) {
        const counts = await src.counts();
        const embOk = (await db.query("SELECT 1 AS x FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'mail_chunk' AND column_name = 'emb'", [cfg.postgresSchema ?? "devon"])).rows.length > 0
          && (await db.query("SELECT 1 AS x FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'mail_chunk' AND column_name = 'emb'", [args.fromSchema])).rows.length > 0;
        out(`Same server: copying by INSERT ... SELECT ${args.fromSchema} -> ${cfg.postgresSchema ?? "devon"}`);
        const r = await copyBySql(db, args.fromSchema, cfg.postgresSchema ?? "devon", opts, embOk,
          { get: () => store.getState(STATE_KEY), set: (v) => store.setState(STATE_KEY, v) }, out);
        const plan = planVectors(counts, opts);
        out(`copied ${r.mails} mails, ${r.chunks} chunks; ${plan.keep} vectors kept, ${plan.reembed} need re-embedding`);
      } else {
        const r = await migrate(src, store, opts);
        r.lines.forEach(out);
      }
    } finally {
      await store.close();
    }
    return 0;
  } finally {
    await src.close();
  }
}
