/**
 * mail/pg-store.ts — Postgres + pgvector MailStore backend.
 *
 * Table and column names are identical to rolodex (mail, mail_chunk, mail_body, mail_attachment, mail_sync_run),
 * so rows copy across without re-embedding: mail_chunk.vec holds the vector as JSON text, mail_chunk.emb the
 * halfvec(768) used by the HNSW index. Everything lives in schema cfg.postgresSchema (default "devon");
 * every connection gets search_path "<schema>, public" because the pgvector types live in public.
 */
import pg from "pg";
import { KEYWORD_CAP, MAIL_COLS, finishStatus, keywordWords, maxPlausibleDate, mailConds, mailValues, queryTerms, rankCands, rowToHit, rowToMail, rrf, type Cand } from "./common.js";
import type { ReconRow, ReconScope, DtLink, MailChunkInput, MailFilter, DbRepairReport, MailHit, MailIndexConfig, MailKind, MailRecord, MailStatus, MailStore, SearchOpts } from "./types.js";

type Row = Record<string, unknown>;
const CAND = 200;
export const EMB_DIM = 768;
/** Same expression as rolodex FTS_INDEX_SQL / FTS_EXPR (db/mailbody.ts): punctuation split so "a@b-c.de" yields a, b, c, de. */
const FTS_EXPR = "to_tsvector('simple', regexp_replace(coalesce(subject, '') || ' ' || coalesce(from_name, '') || ' ' || coalesce(from_addr, ''), '[^[:alnum:]]+', ' ', 'g'))";
const FTS_EXPR_M = FTS_EXPR.replace(/(subject|from_name|from_addr)/g, "m.$1");
const pgRecon = (r: Record<string, unknown>): ReconRow => ({ id: String(r.id), db: String(r.db), dtUuid: String(r.dt_uuid), dtDatabase: String(r.dt_database), dtLocation: String(r.dt_location), dtPath: String(r.dt_path) });
const strip = (s: string): string => s.replace(/\u0000/g, "");
const ident = (s: string): string => { if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) throw new Error(`invalid schema name: ${s}`); return s; };

const vecJson = (v: Float32Array): string => JSON.stringify(Array.from(v));
const parseVec = (s: unknown): Float32Array | null => {
  const t = String(s ?? "");
  if (!t.startsWith("[")) return null;
  try { return Float32Array.from(JSON.parse(t) as number[]); } catch { return null; }
};

export class PgMailStore implements MailStore {
  readonly backend = "postgres" as const;
  private pool: pg.Pool;
  private schema: string;
  private url: string;

  constructor(private cfg: MailIndexConfig) {
    if (!cfg.postgresUrl) throw new Error("postgres backend needs postgresUrl");
    this.url = cfg.postgresUrl;
    this.schema = ident(cfg.postgresSchema || "devon");
    // search_path is a startup parameter: set before the first query, no un-awaited SET racing the caller
    this.pool = new pg.Pool({ connectionString: this.url, max: 4, statement_timeout: 120_000, options: `-c search_path=${this.schema},public` });
  }

  location(): string {
    try { const u = new URL(this.url); return `postgres://${u.host}${u.pathname}#${this.schema}`; } catch { return `postgres#${this.schema}`; }
  }

  /** A dedicated client without statement_timeout, for long statements (CREATE INDEX). */
  private async withLongClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: this.url, statement_timeout: 0 });
    await c.connect();
    try {
      await c.query(`SET search_path TO ${this.schema}, public`);
      await c.query("SET statement_timeout = 0");
      return await fn(c);
    } finally { await c.end(); }
  }

  private q(sql: string, params: unknown[] = []): Promise<pg.QueryResult<Row>> {
    return this.pool.query<Row>(sql, params);
  }

  async init(): Promise<void> {
    await this.q(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
    try { await this.q("CREATE EXTENSION IF NOT EXISTS vector"); }
    catch (e) { throw new Error(`pgvector extension is not available (CREATE EXTENSION vector failed: ${String((e as Error).message).split("\n")[0]}); install pgvector >= 0.7 on the server`); }
    await this.q(`CREATE TABLE IF NOT EXISTS mail (
      id TEXT PRIMARY KEY, db TEXT NOT NULL, dt_uuid TEXT NOT NULL DEFAULT '', date TEXT NOT NULL DEFAULT '',
      added TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', from_addr TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT '', to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]',
      in_reply_to TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT '', dt_location TEXT NOT NULL DEFAULT '', dt_tags TEXT NOT NULL DEFAULT '[]',
      dt_label TEXT NOT NULL DEFAULT '', dt_flagged INTEGER NOT NULL DEFAULT 0, dt_database TEXT NOT NULL DEFAULT '',
      dt_meta_at TEXT NOT NULL DEFAULT '', dt_path TEXT NOT NULL DEFAULT '')`);
    await this.q("CREATE INDEX IF NOT EXISTS mail_db_added ON mail (db, added)");
    await this.q("CREATE INDEX IF NOT EXISTS mail_date ON mail (date)");
    await this.q("CREATE INDEX IF NOT EXISTS mail_thread ON mail (thread_id)");
    await this.q(`CREATE TABLE IF NOT EXISTS mail_chunk (
      mail_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL, vec TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'body', emb halfvec(${EMB_DIM}), PRIMARY KEY (mail_id, seq))`);
    await this.q(`CREATE TABLE IF NOT EXISTS mail_body (
      mail_id TEXT PRIMARY KEY, text_clean TEXT NOT NULL, quoted_stripped TEXT NOT NULL,
      lang TEXT NOT NULL DEFAULT '', body_hash TEXT NOT NULL DEFAULT '', embedded_at TEXT NOT NULL DEFAULT '')`);
    await this.q("CREATE INDEX IF NOT EXISTS mail_body_hash ON mail_body (body_hash)");
    await this.q(`CREATE TABLE IF NOT EXISTS mail_attachment (
      mail_id TEXT NOT NULL, seq INTEGER NOT NULL, filename TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL DEFAULT '',
      size INTEGER NOT NULL DEFAULT 0, content_hash TEXT NOT NULL DEFAULT '', text_extracted_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (mail_id, seq))`);
    await this.q("CREATE INDEX IF NOT EXISTS mail_attachment_hash ON mail_attachment (content_hash)");
    await this.q(`CREATE TABLE IF NOT EXISTS mail_sync_run (
      id TEXT PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT '', pid INTEGER NOT NULL DEFAULT 0,
      host TEXT NOT NULL DEFAULT '', heartbeat_at TEXT NOT NULL DEFAULT '')`);
    await this.q("CREATE TABLE IF NOT EXISTS mail_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const n = Number((await this.q("SELECT COUNT(*) AS n FROM (SELECT 1 FROM mail_chunk LIMIT 50001) s")).rows[0].n);
    if (n <= 50_000) await this.ensureIndexes();
    await this.ensureAddressIndexes();
  }

  /** Indexes behind mail_by_address / person / company filters: lower(from_addr) btree and trigram GIN on lower(to_json), lower(cc_json) (seq scan of 700k+ rows took >1 min under load). Built once, idempotent; failures never block start. */
  async ensureAddressIndexes(): Promise<void> {
    try {
      const have = await this.q("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'mail' AND indexname IN ('mail_from_lower','mail_to_trgm','mail_cc_trgm')", [this.schema]);
      if (have.rows.length >= 3) return;
      await this.withLongClient(async (c) => {
        await c.query("SET maintenance_work_mem = '256MB'");
        await c.query("CREATE INDEX IF NOT EXISTS mail_from_lower ON mail (lower(from_addr))");
        try { await c.query("CREATE EXTENSION IF NOT EXISTS pg_trgm"); } catch { return; }
        await c.query("CREATE INDEX IF NOT EXISTS mail_to_trgm ON mail USING gin (lower(to_json) gin_trgm_ops)");
        await c.query("CREATE INDEX IF NOT EXISTS mail_cc_trgm ON mail USING gin (lower(cc_json) gin_trgm_ops)");
      });
    } catch { /* lookups still work, just slower */ }
  }

  /** Build HNSW + partial NULL-emb + GIN keyword indexes (idempotent). init() calls this only for small tables; large ones: `devon mail-index vec-index`. */
  async ensureIndexes(): Promise<void> {
    await this.withLongClient(async (c) => {
      await c.query("SET maintenance_work_mem = '256MB'");
      await c.query("CREATE INDEX IF NOT EXISTS mail_chunk_emb_hnsw ON mail_chunk USING hnsw (emb halfvec_cosine_ops)");
      await c.query("CREATE INDEX IF NOT EXISTS mail_chunk_emb_null ON mail_chunk (mail_id) WHERE emb IS NULL AND vec <> ''");
      await c.query(`CREATE INDEX IF NOT EXISTS mail_fts_v2 ON mail USING gin ((${FTS_EXPR}))`);
    });
  }

  async upsertMail(m: MailRecord): Promise<void> {
    const vals = mailValues(m).map((v) => (typeof v === "string" ? strip(v) : v));
    const upd = MAIL_COLS.filter((c) => c !== "id").map((c) => `${c}=EXCLUDED.${c}`).join(",");
    await this.q(`INSERT INTO mail (${MAIL_COLS.join(",")}) VALUES (${MAIL_COLS.map((_, i) => `$${i + 1}`).join(",")}) ON CONFLICT (id) DO UPDATE SET ${upd}`, vals);
  }

  private async insertChunks(c: pg.PoolClient, mailId: string, chunks: MailChunkInput[]): Promise<void> {
    await c.query("DELETE FROM mail_chunk WHERE mail_id = $1", [mailId]);
    for (const ch of chunks) {
      const v = ch.vec ? vecJson(ch.vec) : "";
      await c.query(`INSERT INTO mail_chunk (mail_id, seq, text, vec, model, source, emb) VALUES ($1,$2,$3,$4,$5,$6,$7::halfvec)
         ON CONFLICT (mail_id, seq) DO UPDATE SET text=EXCLUDED.text, vec=EXCLUDED.vec, model=EXCLUDED.model, source=EXCLUDED.source, emb=EXCLUDED.emb`,
        [mailId, ch.seq, strip(ch.text), v, ch.vec ? ch.model : "", ch.source, ch.vec && ch.vec.length === EMB_DIM ? v : null]);
    }
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const r = await fn(c);
      await c.query("COMMIT");
      return r;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally { c.release(); }
  }

  async replaceChunks(mailId: string, chunks: MailChunkInput[]): Promise<void> {
    await this.tx((c) => this.insertChunks(c, mailId, chunks));
  }

  async hasMail(id: string): Promise<boolean> {
    return (await this.q("SELECT 1 FROM mail WHERE id = $1", [id])).rowCount! > 0;
  }

  async missingIds(ids: string[]): Promise<string[]> {
    const have = new Set<string>();
    for (let i = 0; i < ids.length; i += 5000) {
      for (const r of (await this.q("SELECT id FROM mail WHERE id = ANY($1::text[])", [ids.slice(i, i + 5000)])).rows) have.add(String(r.id));
    }
    return ids.filter((i) => !have.has(i));
  }

  async chunksToEmbed(limit: number, model?: string) {
    const r = model
      ? await this.q("SELECT mail_id, seq, text FROM mail_chunk WHERE vec = '' OR model <> $2 ORDER BY mail_id, seq LIMIT $1", [limit, model])
      : await this.q("SELECT mail_id, seq, text FROM mail_chunk WHERE vec = '' ORDER BY mail_id, seq LIMIT $1", [limit]);
    return r.rows.map((x) => ({ mailId: String(x.mail_id), seq: Number(x.seq), text: String(x.text) }));
  }

  async setVector(mailId: string, seq: number, vec: Float32Array, model: string): Promise<void> {
    const v = vecJson(vec);
    await this.q("UPDATE mail_chunk SET vec = $3, model = $4, emb = $5::halfvec WHERE mail_id = $1 AND seq = $2", [mailId, seq, v, model, vec.length === EMB_DIM ? v : null]);
  }

  async search(query: string, qvec: Float32Array | null, filter: MailFilter, limit: number, opts: SearchOpts = {}): Promise<MailHit[]> {
    return opts.ranking === "rrf" ? this.searchRrf(query, qvec, filter, limit) : this.searchRolodex(query, qvec, filter, limit);
  }

  /** ANN candidates: the k nearest chunks with their cosine (same query shape and session settings as rolodex loadChunksAnn). `exact` drops the index (selective filters). */
  private async annCands(qvec: Float32Array, filter: MailFilter, k: number, exact: boolean): Promise<Cand[]> {
    const params: unknown[] = [vecJson(qvec)];
    const p = (v: unknown): string => { params.push(v); return `$${params.length}`; };
    const conds = mailConds(filter, p);
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL hnsw.ef_search = 100");
      for (const s of ["SET LOCAL hnsw.iterative_scan = relaxed_order", "SET LOCAL hnsw.max_scan_tuples = 20000"]) {
        await c.query("SAVEPOINT s");
        try { await c.query(s); await c.query("RELEASE SAVEPOINT s"); } catch { await c.query("ROLLBACK TO SAVEPOINT s"); } // needs pgvector >= 0.8
      }
      if (exact) await c.query("SET LOCAL enable_indexscan = off");
      const r = await c.query<Row>(
        `SELECT m.*, c.text AS c_text, c.source AS c_source, 1 - (c.emb <=> $1::halfvec) AS sim
         FROM mail_chunk c JOIN mail m ON m.id = c.mail_id
         WHERE c.emb IS NOT NULL${conds.length ? ` AND ${conds.join(" AND ")}` : ""} ORDER BY c.emb <=> $1::halfvec LIMIT ${Math.max(1, Math.floor(k))}`, params);
      await c.query("COMMIT");
      return r.rows.map((x) => ({ row: x, text: String(x.c_text), source: String(x.c_source ?? "body"), sim: Number(x.sim) })).sort((a, b) => b.sim - a.sim);
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally { c.release(); }
  }

  /** Chunks of mails whose subject/sender contain every word (mode and, newest first) or any word (mode or, best-ranked first); at most `cap` mails. */
  private async keywordCands(qvec: Float32Array | null, filter: MailFilter, ws: string[], cap: number, mode: "and" | "or"): Promise<Cand[]> {
    if (!ws.length) return [];
    const params: unknown[] = [qvec ? vecJson(qvec) : null, ws.join(mode === "and" ? " & " : " | ")];
    const p = (v: unknown): string => { params.push(v); return `$${params.length}`; };
    const conds = mailConds(filter, p);
    const order = mode === "and" ? "m.date DESC" : `ts_rank_cd(${FTS_EXPR_M}, to_tsquery('simple', $2)) DESC, m.date DESC`;
    const r = await this.q(
      `SELECT m.*, c.text AS c_text, c.source AS c_source, CASE WHEN c.emb IS NULL OR $1::text IS NULL THEN 0 ELSE 1 - (c.emb <=> $1::text::halfvec) END AS sim
       FROM mail_chunk c JOIN mail m ON m.id = c.mail_id
       WHERE c.mail_id IN (SELECT m.id FROM mail m WHERE ${FTS_EXPR_M} @@ to_tsquery('simple', $2)${conds.length ? ` AND ${conds.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ${cap})`, params);
    return r.rows.map((x) => ({ row: x, text: String(x.c_text), source: String(x.c_source ?? "body"), sim: Number(x.sim) }));
  }

  /** rolodex searchMail on Postgres: ANN candidates + AND->OR keyword candidates, cosine + 0.1 x keyword share + boost, best chunk per mail. */
  private async searchRolodex(query: string, qvec: Float32Array | null, filter: MailFilter, limit: number): Promise<MailHit[]> {
    const lim = Math.min(Math.max(Math.floor(limit), 1), 50);
    const filtered = !!(filter.person?.trim() || filter.addresses?.length || filter.company?.trim());
    const idOf = (c: Cand): string => String(c.row.id);
    let cands: Cand[] = [];
    if (qvec && qvec.length === EMB_DIM) {
      const k = lim * 20;
      const distinct = (cs: Cand[]): number => new Set(cs.map(idOf)).size;
      cands = await this.annCands(qvec, filter, k, false);
      if (cands.length >= k && distinct(cands) < lim) cands = await this.annCands(qvec, filter, k * 5, false);
      if (distinct(cands) < lim && filtered) cands = await this.annCands(qvec, filter, k * 5, true);
    }
    const ws = keywordWords(query);
    const andC = await this.keywordCands(qvec, filter, ws, KEYWORD_CAP, "and");
    const seen = new Set(andC.map(idOf));
    let kwCands = andC;
    if (ws.length >= 2 && seen.size < lim * 4) {
      const more = (await this.keywordCands(qvec, filter, ws, KEYWORD_CAP, "or")).filter((c) => !seen.has(idOf(c)));
      const keep = new Set([...new Set(more.map(idOf))].slice(0, Math.max(0, KEYWORD_CAP - seen.size)));
      kwCands = [...andC, ...more.filter((c) => keep.has(idOf(c)))];
    }
    const hits = rankCands([...cands, ...kwCands], ws, new Set(kwCands.map(idOf)), lim, !qvec);
    const att = hits.filter((h) => h.attachment);
    if (att.length) {
      const r = await this.q("SELECT mail_id, seq, filename FROM mail_attachment WHERE mail_id = ANY($1::text[])", [att.map((h) => h.mailId)]);
      const names = new Map(r.rows.map((x) => [`${x.mail_id}#${x.seq}`, String(x.filename)]));
      for (const h of att) h.attachment!.filename = names.get(`${h.mailId}#${h.attachment!.seq}`) ?? "";
    }
    return hits;
  }

  private async searchRrf(query: string, qvec: Float32Array | null, filter: MailFilter, limit: number): Promise<MailHit[]> {
    const snippets = new Map<string, string>();
    const lists: string[][] = [];
    const c = await this.pool.connect();
    try {
      if (qvec && qvec.length === EMB_DIM) {
        const params: unknown[] = [vecJson(qvec)];
        const p = (v: unknown): string => { params.push(v); return `$${params.length}`; };
        const conds = mailConds(filter, p);
        await c.query("BEGIN");
        await c.query("SET LOCAL hnsw.ef_search = 100");
        for (const s of ["SET LOCAL hnsw.iterative_scan = relaxed_order", "SET LOCAL hnsw.max_scan_tuples = 20000"]) {
          await c.query("SAVEPOINT s");
          try { await c.query(s); await c.query("RELEASE SAVEPOINT s"); } catch { await c.query("ROLLBACK TO SAVEPOINT s"); } // needs pgvector >= 0.8
        }
        const r = await c.query<Row>(
          `SELECT c.mail_id AS mail_id, c.text AS text FROM mail_chunk c JOIN mail m ON m.id = c.mail_id
           WHERE c.emb IS NOT NULL${conds.length ? ` AND ${conds.join(" AND ")}` : ""} ORDER BY c.emb <=> $1::halfvec LIMIT ${CAND * 3}`, params);
        await c.query("COMMIT");
        const seen: string[] = [];
        for (const x of r.rows) {
          const id = String(x.mail_id);
          if (seen.includes(id)) continue;
          seen.push(id);
          snippets.set(id, String(x.text));
          if (seen.length >= CAND) break;
        }
        lists.push(seen);
      }
      const terms = queryTerms(query);
      if (terms.length) {
        const params: unknown[] = [terms.join(" | ")];
        const p = (v: unknown): string => { params.push(v); return `$${params.length}`; };
        const conds = mailConds(filter, p);
        const r = await c.query<Row>(
          `SELECT m.id AS mail_id, (SELECT text FROM mail_chunk WHERE mail_id = m.id ORDER BY seq LIMIT 1) AS text
           FROM mail m WHERE ${FTS_EXPR_M} @@ to_tsquery('simple', $1)${conds.length ? ` AND ${conds.join(" AND ")}` : ""}
           ORDER BY ts_rank(${FTS_EXPR_M}, to_tsquery('simple', $1)) DESC, m.date DESC LIMIT ${CAND}`, params);
        lists.push(r.rows.map((x) => {
          const id = String(x.mail_id);
          if (!snippets.has(id) && x.text) snippets.set(id, String(x.text));
          return id;
        }));
      }
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally { c.release(); }

    const top = rrf(lists, limit);
    if (!top.length) return [];
    const mails = new Map<string, Row>();
    for (const r of (await this.q("SELECT * FROM mail WHERE id = ANY($1::text[])", [top.map((t) => t.id)])).rows) mails.set(String(r.id), r);
    return top.filter((t) => mails.has(t.id)).map((t) => rowToHit(mails.get(t.id)!, snippets.get(t.id) || String(mails.get(t.id)!.subject), t.score));
  }

  async byAddress(address: string, opts: { since?: string; limit?: number }): Promise<MailRecord[]> {
    const params: unknown[] = [];
    const conds = mailConds({ addresses: [address], since: opts.since }, (v) => { params.push(v); return `$${params.length}`; });
    params.push(opts.limit ?? 100);
    const r = await this.q(`SELECT m.* FROM mail m WHERE ${conds.join(" AND ")} ORDER BY m.date DESC, m.id LIMIT $${params.length}`, params);
    return r.rows.map(rowToMail);
  }

  async status(configuredModel: string): Promise<MailStatus> {
    const group = async (sql: string): Promise<Record<string, number>> => Object.fromEntries((await this.q(sql)).rows.map((r) => [String(r.k), Number(r.n)]));
    const mm = (await this.q("SELECT COUNT(*) AS n, MIN(date) FILTER (WHERE date <> '' AND date <= $1) AS lo, MAX(date) FILTER (WHERE date <> '' AND date <= $1) AS hi, COUNT(*) FILTER (WHERE date = '' OR date > $1) AS bad FROM mail", [maxPlausibleDate()])).rows[0];
    const cc = (await this.q("SELECT COUNT(*) AS n, SUM(CASE WHEN vec <> '' THEN 1 ELSE 0 END) AS e FROM mail_chunk")).rows[0];
    const nochunk = (await this.q("SELECT COUNT(*) AS n FROM mail m WHERE NOT EXISTS (SELECT 1 FROM mail_chunk c WHERE c.mail_id = m.id)")).rows[0];
    return finishStatus({
      backend: "postgres", location: this.location(), mails: Number(mm.n), chunks: Number(cc.n), embeddedChunks: Number(cc.e ?? 0),
      mailsWithoutChunks: Number(nochunk.n), byKind: await group("SELECT kind AS k, COUNT(*) AS n FROM mail GROUP BY kind"),
      models: await group("SELECT model AS k, COUNT(*) AS n FROM mail_chunk WHERE vec <> '' GROUP BY model"),
      oldest: String(mm.lo ?? ""), newest: String(mm.hi ?? ""), implausibleDates: Number(mm.bad ?? 0), byDb: await group("SELECT db AS k, COUNT(*) AS n FROM mail GROUP BY db"),
    }, configuredModel);
  }

  async getState(key: string): Promise<string | undefined> {
    return (await this.q("SELECT value FROM mail_state WHERE key = $1", [key])).rows[0]?.value as string | undefined;
  }

  async setState(key: string, value: string): Promise<void> {
    await this.q("INSERT INTO mail_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [key, strip(value)]);
  }

  async exportPage(afterId: string, limit: number): Promise<{ mails: MailRecord[]; chunks: MailChunkInput[] }> {
    const rows = (await this.q("SELECT * FROM mail WHERE id > $1 ORDER BY id LIMIT $2", [afterId, limit])).rows;
    const ids = rows.map((r) => String(r.id));
    const cr = ids.length ? (await this.q("SELECT mail_id, seq, text, vec, model, source FROM mail_chunk WHERE mail_id = ANY($1::text[]) ORDER BY mail_id, seq", [ids])).rows : [];
    return {
      mails: rows.map(rowToMail),
      chunks: cr.map((c) => ({ mailId: String(c.mail_id), seq: Number(c.seq), text: String(c.text), source: String(c.source), vec: parseVec(c.vec), model: String(c.model) })),
    };
  }

  async headerPage(afterId: string, limit: number): Promise<MailRecord[]> {
    return (await this.q("SELECT * FROM mail WHERE id > $1 ORDER BY id LIMIT $2", [afterId, limit])).rows.map(rowToMail);
  }

  async repairDbNames(execute: boolean): Promise<DbRepairReport> {
    const shard = "db ~* '^[0-9a-f]{1,2}$'";
    const fix = `${shard} AND dt_database <> '' AND dt_database !~* '^[0-9a-f]{1,2}$'`;
    const bad = Number((await this.q(`SELECT COUNT(*) AS n FROM mail WHERE ${shard}`)).rows[0].n);
    const by = (await this.q(`SELECT dt_database AS k, COUNT(*) AS n FROM mail WHERE ${fix} GROUP BY dt_database`)).rows;
    const byDb = Object.fromEntries(by.map((r) => [String(r.k), Number(r.n)]));
    const fixable = Object.values(byDb).reduce((a, b) => a + b, 0);
    if (execute && fixable) await this.q(`UPDATE mail SET db = dt_database WHERE ${fix}`);
    return { executed: execute, badRows: bad, fixable, unresolved: bad - fixable, byDb };
  }

  async unlinkedPage(afterId: string, limit: number): Promise<MailRecord[]> {
    return (await this.q("SELECT * FROM mail WHERE dt_uuid = '' AND id > $1 ORDER BY id LIMIT $2", [afterId, limit])).rows.map(rowToMail);
  }

  async setDtLinks(links: DtLink[]): Promise<void> {
    for (const l of links) {
      await this.q("UPDATE mail SET db = $1, dt_uuid = $2, dt_database = $3, dt_path = $4, dt_location = $5, dt_meta_at = $6 WHERE id = $7", [l.db, l.dtUuid, l.dtDatabase, l.dtPath, l.dtLocation, l.at, l.id]);
    }
  }

  async reconcilePage(afterId: string, limit: number, scope: ReconScope): Promise<ReconRow[]> {
    const p: unknown[] = [afterId];
    const ph = (v: unknown): string => { p.push(v); return `$${p.length}`; };
    let where = "dt_uuid <> '' AND id > $1";
    if (scope.dbs) {
      const ors: string[] = [];
      if (scope.dbs.length) {
        const d = ph(scope.dbs);
        ors.push(`(db = ANY(${d}::text[])${scope.since ? ` AND (added >= ${ph(scope.since)} OR dt_meta_at >= ${ph(scope.since)})` : ""})`);
      }
      if (scope.alwaysDbs?.length) ors.push(`db = ANY(${ph(scope.alwaysDbs)}::text[])`);
      where += ors.length ? ` AND (${ors.join(" OR ")})` : " AND false";
    }
    const rows = (await this.q(`SELECT id, db, dt_uuid, dt_database, dt_location, dt_path FROM mail WHERE ${where} ORDER BY id LIMIT ${ph(limit)}`, p)).rows;
    return rows.map(pgRecon);
  }

  async rowsByIds(ids: string[]): Promise<ReconRow[]> {
    const out: ReconRow[] = [];
    for (let i = 0; i < ids.length; i += 5000) {
      out.push(...(await this.q("SELECT id, db, dt_uuid, dt_database, dt_location, dt_path FROM mail WHERE id = ANY($1::text[])", [ids.slice(i, i + 5000)])).rows.map(pgRecon));
    }
    return out;
  }

  async deleteMails(ids: string[]): Promise<void> {
    for (let i = 0; i < ids.length; i += 1000) {
      const part = ids.slice(i, i + 1000);
      await this.tx(async (c) => {
        for (const t of ["mail_chunk", "mail_body", "mail_attachment"]) await c.query(`DELETE FROM ${t} WHERE mail_id = ANY($1::text[])`, [part]);
        await c.query("DELETE FROM mail WHERE id = ANY($1::text[])", [part]);
      });
    }
  }

  async setKinds(updates: { id: string; kind: MailKind }[]): Promise<void> {
    if (!updates.length) return;
    await this.q("UPDATE mail m SET kind = u.kind FROM unnest($1::text[], $2::text[]) AS u(id, kind) WHERE m.id = u.id", [updates.map((u) => u.id), updates.map((u) => u.kind)]);
  }

  async importPage(page: { mails: MailRecord[]; chunks: MailChunkInput[] }): Promise<void> {
    const byMail = new Map<string, MailChunkInput[]>();
    for (const c of page.chunks) byMail.set(c.mailId, [...(byMail.get(c.mailId) ?? []), c]);
    for (const m of page.mails) {
      await this.upsertMail(m);
      await this.replaceChunks(m.id, byMail.get(m.id) ?? []);
    }
  }

  async close(): Promise<void> { await this.pool.end(); }

  /** test helper: drop the whole schema */
  async dropSchema(): Promise<void> { await this.q(`DROP SCHEMA IF EXISTS ${this.schema} CASCADE`); }
}
