/**
 * mail/sqlite-store.ts — default MailStore backend (better-sqlite3, WAL).
 *
 * Vectors are float32 little-endian BLOBs in mail_chunk.vec; cosine similarity is BRUTE FORCE in JS.
 * That is fine up to ~500k chunks: the metadata filter (person/company/since/kinds/addresses) is applied
 * first in SQL, so only matching chunks are scored. Beyond that use the Postgres backend (pgvector HNSW).
 * Keyword side: FTS5 over chunk text + mail subject/sender, MATCH with every term quoted. The two ranked
 * lists are fused with reciprocal-rank fusion (k=60). Table/column names mirror rolodex.
 */
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { KEYWORD_CAP, MAIL_COLS, blobToVec, cosine, finishStatus, keywordWords, maxPlausibleDate, mailConds, mailValues, queryTerms, rankCands, rowToHit, rowToMail, rrf, vecToBlob, type Cand } from "./common.js";
import type { ReconRow, ReconScope, DtLink, MailChunkInput, MailFilter, DbRepairReport, MailHit, MailKind, MailRecord, MailStatus, MailStore, SearchOpts } from "./types.js";

type Row = Record<string, unknown>;
const CAND = 200;
const rowToRecon = (r: Row): ReconRow => ({ id: String(r.id), db: String(r.db), dtUuid: String(r.dt_uuid), dtDatabase: String(r.dt_database), dtLocation: String(r.dt_location), dtPath: String(r.dt_path) });
const clean = (s: string): string => s.replace(/\u0000/g, "");

export class SqliteMailStore implements MailStore {
  readonly backend = "sqlite" as const;
  private db: Database.Database;

  constructor(private file: string, private dim = 768) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
  }

  location(): string { return this.file; }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mail (
        id TEXT PRIMARY KEY, db TEXT NOT NULL, dt_uuid TEXT NOT NULL DEFAULT '', date TEXT NOT NULL DEFAULT '',
        added TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', from_addr TEXT NOT NULL DEFAULT '',
        from_name TEXT NOT NULL DEFAULT '', to_json TEXT NOT NULL DEFAULT '[]', cc_json TEXT NOT NULL DEFAULT '[]',
        in_reply_to TEXT NOT NULL DEFAULT '', thread_id TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT '', dt_location TEXT NOT NULL DEFAULT '', dt_tags TEXT NOT NULL DEFAULT '[]',
        dt_label TEXT NOT NULL DEFAULT '', dt_flagged INTEGER NOT NULL DEFAULT 0, dt_database TEXT NOT NULL DEFAULT '',
        dt_meta_at TEXT NOT NULL DEFAULT '', dt_path TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS mail_db_added ON mail (db, added);
      CREATE INDEX IF NOT EXISTS mail_date ON mail (date);
      CREATE INDEX IF NOT EXISTS mail_thread ON mail (thread_id);
      CREATE TABLE IF NOT EXISTS mail_chunk (
        mail_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL, vec BLOB,
        model TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'body', PRIMARY KEY (mail_id, seq));
      CREATE TABLE IF NOT EXISTS mail_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS mail_fts USING fts5(text, subject, sender, mail_id UNINDEXED, seq UNINDEXED);
    `);
  }

  /** Rebuild the FTS rows of one mail (chunks + subject/sender); a mail without chunks keeps one subject-only row (seq -1). */
  private reindex(id: string): void {
    const m = this.db.prepare("SELECT subject, from_name, from_addr FROM mail WHERE id = ?").get(id) as Row | undefined;
    this.db.prepare("DELETE FROM mail_fts WHERE mail_id = ?").run(id);
    if (!m) return;
    const sender = `${m.from_name} ${m.from_addr}`;
    const ins = this.db.prepare("INSERT INTO mail_fts (text, subject, sender, mail_id, seq) VALUES (?, ?, ?, ?, ?)");
    const chunks = this.db.prepare("SELECT seq, text FROM mail_chunk WHERE mail_id = ? ORDER BY seq").all(id) as Row[];
    if (!chunks.length) ins.run("", m.subject, sender, id, -1);
    for (const c of chunks) ins.run(c.text, m.subject, sender, id, c.seq);
  }

  private putMail(m: MailRecord): void {
    const cols = MAIL_COLS.join(",");
    const upd = MAIL_COLS.filter((c) => c !== "id").map((c) => `${c}=excluded.${c}`).join(",");
    this.db.prepare(`INSERT INTO mail (${cols}) VALUES (${MAIL_COLS.map(() => "?").join(",")}) ON CONFLICT(id) DO UPDATE SET ${upd}`)
      .run(...mailValues({ ...m, id: clean(m.id), subject: clean(m.subject), fromName: clean(m.fromName) }));
    this.reindex(m.id);
  }

  private putChunks(mailId: string, chunks: MailChunkInput[]): void {
    this.db.prepare("DELETE FROM mail_chunk WHERE mail_id = ?").run(mailId);
    const ins = this.db.prepare("INSERT INTO mail_chunk (mail_id, seq, text, vec, model, source) VALUES (?, ?, ?, ?, ?, ?)");
    for (const c of chunks) ins.run(mailId, c.seq, clean(c.text), c.vec ? vecToBlob(c.vec) : null, c.vec ? c.model : "", c.source);
    this.reindex(mailId);
  }

  async upsertMail(m: MailRecord): Promise<void> { this.db.transaction(() => this.putMail(m))(); }

  async replaceChunks(mailId: string, chunks: MailChunkInput[]): Promise<void> {
    this.db.transaction(() => this.putChunks(mailId, chunks))();
  }

  async hasMail(id: string): Promise<boolean> {
    return !!this.db.prepare("SELECT 1 FROM mail WHERE id = ?").get(id);
  }

  async missingIds(ids: string[]): Promise<string[]> {
    const have = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      for (const r of this.db.prepare(`SELECT id FROM mail WHERE id IN (${part.map(() => "?").join(",")})`).all(...part) as Row[]) have.add(String(r.id));
    }
    return ids.filter((i) => !have.has(i));
  }

  async chunksToEmbed(limit: number, model?: string) {
    const sql = model
      ? "SELECT mail_id, seq, text FROM mail_chunk WHERE vec IS NULL OR model <> ? ORDER BY mail_id, seq LIMIT ?"
      : "SELECT mail_id, seq, text FROM mail_chunk WHERE vec IS NULL ORDER BY mail_id, seq LIMIT ?";
    const rows = (model ? this.db.prepare(sql).all(model, limit) : this.db.prepare(sql).all(limit)) as Row[];
    return rows.map((r) => ({ mailId: String(r.mail_id), seq: Number(r.seq), text: String(r.text) }));
  }

  async setVector(mailId: string, seq: number, vec: Float32Array, model: string): Promise<void> {
    this.db.prepare("UPDATE mail_chunk SET vec = ?, model = ? WHERE mail_id = ? AND seq = ?").run(vecToBlob(vec), model, mailId, seq);
  }

  async search(query: string, qvec: Float32Array | null, filter: MailFilter, limit: number, opts: SearchOpts = {}): Promise<MailHit[]> {
    return opts.ranking === "rrf" ? this.searchRrf(query, qvec, filter, limit) : this.searchRolodex(query, qvec, filter, limit);
  }

  /** Same formula as the Postgres backend (cosine + 0.1 x keyword share + boost, best chunk per mail), exact over all matching chunks. Attachment filenames are not stored in SQLite (filename ""). */
  private searchRolodex(query: string, qvec: Float32Array | null, filter: MailFilter, limit: number): MailHit[] {
    const lim = Math.min(Math.max(Math.floor(limit), 1), 50);
    const ws = keywordWords(query);
    const params: unknown[] = [];
    const p = (v: unknown): string => { params.push(v); return "?"; };
    const conds = mailConds(filter, p);
    const where = conds.length ? ` AND ${conds.join(" AND ")}` : "";
    const rows = this.db.prepare(
      `SELECT m.*, c.text AS c_text, c.source AS c_source, c.vec AS c_vec FROM mail_chunk c JOIN mail m ON m.id = c.mail_id WHERE c.vec IS NOT NULL${where}`,
    ).all(...params) as Row[];
    const cands: Cand[] = [];
    for (const r of rows) {
      const v = blobToVec(r.c_vec as Buffer);
      if (v) cands.push({ row: r, text: String(r.c_text), source: String(r.c_source ?? "body"), sim: qvec ? cosine(qvec, v) : 0 });
    }
    // keyword source: mails whose subject/sender contain every word, else (>= 2 words, too few mails) any word
    const kwIds = new Set<string>();
    const run = (mode: "and" | "or"): string[] => {
      if (!ws.length) return [];
      const kp: unknown[] = [];
      const kq = (v: unknown): string => { kp.push(v); return "?"; };
      const kc = mailConds(filter, kq);
      const hay = "lower(m.subject || ' ' || m.from_name || ' ' || m.from_addr)";
      const likes = ws.map((w) => `${hay} LIKE ${kq(`%${w}%`)}`);
      const rs = this.db.prepare(
        `SELECT m.id AS id FROM mail m WHERE ${kc.length ? `${kc.join(" AND ")} AND ` : ""}(${likes.join(mode === "and" ? " AND " : " OR ")}) ORDER BY m.date DESC LIMIT ${KEYWORD_CAP}`,
      ).all(...kp) as Row[];
      return rs.map((x) => String(x.id));
    };
    for (const id of run("and")) kwIds.add(id);
    if (ws.length >= 2 && kwIds.size < lim * 4) for (const id of run("or")) if (kwIds.size < KEYWORD_CAP) kwIds.add(id);
    return rankCands(cands, ws, kwIds, lim, !qvec);
  }

  private async searchRrf(query: string, qvec: Float32Array | null, filter: MailFilter, limit: number): Promise<MailHit[]> {
    const params: unknown[] = [];
    const p = (v: unknown): string => { params.push(v); return "?"; };
    const conds = mailConds(filter, p);
    const where = conds.length ? ` AND ${conds.join(" AND ")}` : "";
    const snippets = new Map<string, string>();
    const lists: string[][] = [];

    if (qvec) {
      const rows = this.db.prepare(
        `SELECT c.mail_id AS mail_id, c.text AS text, c.vec AS vec FROM mail_chunk c JOIN mail m ON m.id = c.mail_id WHERE c.vec IS NOT NULL${where}`,
      ).all(...params) as Row[];
      const scored: { id: string; text: string; s: number }[] = [];
      for (const r of rows) {
        const v = blobToVec(r.vec as Buffer);
        if (v) scored.push({ id: String(r.mail_id), text: String(r.text), s: cosine(qvec, v) });
      }
      scored.sort((a, b) => b.s - a.s);
      const seen: string[] = [];
      for (const s of scored) {
        if (seen.includes(s.id)) continue;
        seen.push(s.id);
        if (!snippets.has(s.id)) snippets.set(s.id, s.text);
        if (seen.length >= CAND) break;
      }
      lists.push(seen);
    }

    const terms = queryTerms(query);
    if (terms.length) {
      const kp: unknown[] = [terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ")];
      const kq = (v: unknown): string => { kp.push(v); return "?"; };
      const kc = mailConds(filter, kq);
      const rows = this.db.prepare(
        `SELECT f.mail_id AS mail_id, f.text AS text, bm25(mail_fts) AS r FROM mail_fts f JOIN mail m ON m.id = f.mail_id WHERE mail_fts MATCH ?${kc.length ? ` AND ${kc.join(" AND ")}` : ""} ORDER BY r LIMIT ${CAND * 3}`,
      ).all(...kp) as Row[];
      const seen: string[] = [];
      for (const r of rows) {
        const id = String(r.mail_id);
        if (seen.includes(id)) continue;
        seen.push(id);
        if (!snippets.has(id)) snippets.set(id, String(r.text));
        if (seen.length >= CAND) break;
      }
      lists.push(seen);
    }

    const top = rrf(lists, limit);
    if (!top.length) return [];
    const mails = new Map<string, Row>();
    for (const r of this.db.prepare(`SELECT * FROM mail WHERE id IN (${top.map(() => "?").join(",")})`).all(...top.map((t) => t.id)) as Row[]) mails.set(String(r.id), r);
    return top.filter((t) => mails.has(t.id)).map((t) => rowToHit(mails.get(t.id)!, snippets.get(t.id) || String(mails.get(t.id)!.subject), t.score));
  }

  async byAddress(address: string, opts: { since?: string; limit?: number }): Promise<MailRecord[]> {
    const params: unknown[] = [];
    const conds = mailConds({ addresses: [address], since: opts.since }, (v) => { params.push(v); return "?"; });
    const rows = this.db.prepare(`SELECT m.* FROM mail m WHERE ${conds.join(" AND ")} ORDER BY m.date DESC, m.id LIMIT ?`).all(...params, opts.limit ?? 100) as Row[];
    return rows.map(rowToMail);
  }

  async status(configuredModel: string): Promise<MailStatus> {
    const one = (sql: string): Row => this.db.prepare(sql).get() as Row;
    const group = (sql: string): Record<string, number> => Object.fromEntries((this.db.prepare(sql).all() as Row[]).map((r) => [String(r.k), Number(r.n)]));
    const cut = maxPlausibleDate().replace(/'/g, "");
    const mm = one(`SELECT COUNT(*) AS n, MIN(CASE WHEN date <> '' AND date <= '${cut}' THEN date END) AS lo, MAX(CASE WHEN date <> '' AND date <= '${cut}' THEN date END) AS hi, SUM(CASE WHEN date = '' OR date > '${cut}' THEN 1 ELSE 0 END) AS bad FROM mail`);
    const cc = one("SELECT COUNT(*) AS n, SUM(CASE WHEN vec IS NOT NULL THEN 1 ELSE 0 END) AS e FROM mail_chunk");
    const nochunk = one("SELECT COUNT(*) AS n FROM mail m WHERE NOT EXISTS (SELECT 1 FROM mail_chunk c WHERE c.mail_id = m.id)");
    return finishStatus({
      backend: "sqlite", location: this.file, mails: Number(mm.n), chunks: Number(cc.n), embeddedChunks: Number(cc.e ?? 0),
      mailsWithoutChunks: Number(nochunk.n), byKind: group("SELECT kind AS k, COUNT(*) AS n FROM mail GROUP BY kind"),
      models: group("SELECT model AS k, COUNT(*) AS n FROM mail_chunk WHERE vec IS NOT NULL GROUP BY model"),
      oldest: String(mm.lo ?? ""), newest: String(mm.hi ?? ""), implausibleDates: Number(mm.bad ?? 0), byDb: group("SELECT db AS k, COUNT(*) AS n FROM mail GROUP BY db"),
    }, configuredModel);
  }

  async getState(key: string): Promise<string | undefined> {
    return (this.db.prepare("SELECT value FROM mail_state WHERE key = ?").get(key) as Row | undefined)?.value as string | undefined;
  }

  async setState(key: string, value: string): Promise<void> {
    this.db.prepare("INSERT INTO mail_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  async exportPage(afterId: string, limit: number): Promise<{ mails: MailRecord[]; chunks: MailChunkInput[] }> {
    const rows = this.db.prepare("SELECT * FROM mail WHERE id > ? ORDER BY id LIMIT ?").all(afterId, limit) as Row[];
    const chunks: MailChunkInput[] = [];
    const q = this.db.prepare("SELECT mail_id, seq, text, vec, model, source FROM mail_chunk WHERE mail_id = ? ORDER BY seq");
    for (const m of rows) {
      for (const c of q.all(m.id) as Row[]) {
        chunks.push({ mailId: String(c.mail_id), seq: Number(c.seq), text: String(c.text), source: String(c.source), vec: blobToVec(c.vec as Buffer), model: String(c.model) });
      }
    }
    return { mails: rows.map(rowToMail), chunks };
  }

  async headerPage(afterId: string, limit: number): Promise<MailRecord[]> {
    return (this.db.prepare("SELECT * FROM mail WHERE id > ? ORDER BY id LIMIT ?").all(afterId, limit) as Row[]).map(rowToMail);
  }

  async repairDbNames(execute: boolean): Promise<DbRepairReport> {
    const hex = (c: string) => `(length(${c}) BETWEEN 1 AND 2 AND ${c} NOT GLOB '*[^0-9a-fA-F]*')`;
    const fix = `${hex("db")} AND dt_database <> '' AND NOT ${hex("dt_database")}`;
    const bad = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM mail WHERE ${hex("db")}`).get() as Row).n);
    const by = this.db.prepare(`SELECT dt_database AS k, COUNT(*) AS n FROM mail WHERE ${fix} GROUP BY dt_database`).all() as Row[];
    const byDb = Object.fromEntries(by.map((r) => [String(r.k), Number(r.n)]));
    const fixable = Object.values(byDb).reduce((a, b) => a + b, 0);
    if (execute && fixable) this.db.prepare(`UPDATE mail SET db = dt_database WHERE ${fix}`).run();
    return { executed: execute, badRows: bad, fixable, unresolved: bad - fixable, byDb };
  }

  async unlinkedPage(afterId: string, limit: number): Promise<MailRecord[]> {
    return (this.db.prepare("SELECT * FROM mail WHERE dt_uuid = '' AND id > ? ORDER BY id LIMIT ?").all(afterId, limit) as Row[]).map(rowToMail);
  }

  async setDtLinks(links: DtLink[]): Promise<void> {
    const st = this.db.prepare("UPDATE mail SET db = ?, dt_uuid = ?, dt_database = ?, dt_path = ?, dt_location = ?, dt_meta_at = ? WHERE id = ?");
    this.db.transaction(() => { for (const l of links) st.run(l.db, l.dtUuid, l.dtDatabase, l.dtPath, l.dtLocation, l.at, l.id); })();
  }

  async setKinds(updates: { id: string; kind: MailKind }[]): Promise<void> {
    const st = this.db.prepare("UPDATE mail SET kind = ? WHERE id = ?");
    this.db.transaction(() => { for (const u of updates) st.run(u.kind, u.id); })();
  }

  async importPage(page: { mails: MailRecord[]; chunks: MailChunkInput[] }): Promise<void> {
    this.db.transaction(() => {
      const byMail = new Map<string, MailChunkInput[]>();
      for (const c of page.chunks) byMail.set(c.mailId, [...(byMail.get(c.mailId) ?? []), c]);
      for (const m of page.mails) {
        this.putMail(m);
        this.putChunks(m.id, byMail.get(m.id) ?? []);
      }
    })();
  }

  async reconcilePage(afterId: string, limit: number, scope: ReconScope): Promise<ReconRow[]> {
    const p: unknown[] = [afterId];
    let where = "dt_uuid <> '' AND id > ?";
    if (scope.dbs) {
      const ors: string[] = [];
      if (scope.dbs.length) { ors.push(`(db IN (${scope.dbs.map(() => "?").join(",")})${scope.since ? " AND (added >= ? OR dt_meta_at >= ?)" : ""})`); p.push(...scope.dbs); if (scope.since) p.push(scope.since, scope.since); }
      if (scope.alwaysDbs?.length) { ors.push(`db IN (${scope.alwaysDbs.map(() => "?").join(",")})`); p.push(...scope.alwaysDbs); }
      where += ors.length ? ` AND (${ors.join(" OR ")})` : " AND 0";
    }
    return (this.db.prepare(`SELECT id, db, dt_uuid, dt_database, dt_location, dt_path FROM mail WHERE ${where} ORDER BY id LIMIT ?`).all(...p, limit) as Row[]).map(rowToRecon);
  }

  async rowsByIds(ids: string[]): Promise<ReconRow[]> {
    const out: ReconRow[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      out.push(...(this.db.prepare(`SELECT id, db, dt_uuid, dt_database, dt_location, dt_path FROM mail WHERE id IN (${part.map(() => "?").join(",")})`).all(...part) as Row[]).map(rowToRecon));
    }
    return out;
  }

  async deleteMails(ids: string[]): Promise<void> {
    this.db.transaction(() => {
      for (const id of ids) {
        this.db.prepare("DELETE FROM mail_fts WHERE mail_id = ?").run(id);
        this.db.prepare("DELETE FROM mail_chunk WHERE mail_id = ?").run(id);
        this.db.prepare("DELETE FROM mail WHERE id = ?").run(id);
      }
    })();
  }

  async close(): Promise<void> { this.db.close(); }
}
