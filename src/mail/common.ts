/** mail/common.ts — pieces shared by both stores: filter SQL, row mapping, rank fusion, vector blobs. */
import type { MailFilter, MailHit, MailKind, MailRecord } from "./types.js";

const likeEsc = (s: string): string => s.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * WHERE conditions on table alias `m` (mail). `p(value)` registers a bind value and returns its placeholder
 * (`?` for sqlite, `$n` for postgres), so values must be registered in the order they appear in the SQL.
 */
export function mailConds(f: MailFilter, p: (v: unknown) => string): string[] {
  const out: string[] = [];
  if (f.person?.trim()) {
    const v = `%${likeEsc(f.person.trim())}%`;
    out.push(`(${["m.from_addr", "m.from_name", "m.to_json", "m.cc_json"].map((c) => `lower(${c}) LIKE ${p(v)} ESCAPE '\\'`).join(" OR ")})`);
  }
  if (f.addresses?.length) {
    const parts = f.addresses.map((a) => a.trim().toLowerCase()).filter(Boolean).map((a) => {
      const like = `%${likeEsc(a)}%`;
      return `(lower(m.from_addr) = ${p(a)} OR lower(m.to_json) LIKE ${p(like)} ESCAPE '\\' OR lower(m.cc_json) LIKE ${p(like)} ESCAPE '\\')`;
    });
    if (parts.length) out.push(`(${parts.join(" OR ")})`);
  }
  if (f.company?.trim()) {
    const d = likeEsc(f.company.trim().replace(/^@/, ""));
    const at = `%@${d}%`;
    const sub = `%.${d}%`;
    out.push(`(${["m.from_addr", "m.to_json", "m.cc_json"].map((c) => `lower(${c}) LIKE ${p(at)} ESCAPE '\\' OR lower(${c}) LIKE ${p(sub)} ESCAPE '\\'`).join(" OR ")})`);
  }
  if (f.since) out.push(`m.date >= ${p(f.since)}`);
  if (f.kinds?.length) out.push(`m.kind IN (${f.kinds.map((k) => p(k)).join(",")})`);
  return out;
}

export const MAIL_COLS = ["id", "db", "dt_uuid", "date", "added", "subject", "from_addr", "from_name", "to_json", "cc_json", "in_reply_to", "thread_id", "size", "kind", "dt_location", "dt_tags", "dt_label", "dt_flagged", "dt_database", "dt_meta_at", "dt_path"] as const;

/** rolodex wrote a 1-2 char hex shard of the item uuid into `db`; real DEVONthink database names never look like that. */
export function isShardDb(db: string): boolean { return /^[0-9a-f]{1,2}$/i.test(db); }

/** The DEVONthink database name for a row: `db` unless it is a hex shard and dt_database holds the name. */
export function resolveDbName(db: string, dtDatabase?: string): string {
  const d = (dtDatabase ?? "").trim();
  return isShardDb(db) && d && !isShardDb(d) ? d : db;
}

/** Plausible mail dates: non-empty and not later than now + 1 day (ISO string compare). */
export function maxPlausibleDate(now = new Date()): string { return new Date(now.getTime() + 86_400_000).toISOString(); }

export function mailValues(m: MailRecord): unknown[] {
  return [m.id, m.db, m.dtUuid, m.date, m.date, m.subject, m.fromAddr, m.fromName, JSON.stringify(m.to), JSON.stringify(m.cc), "", m.threadId, 0, m.kind, "", "[]", "", 0, m.db, "", ""];
}

function jsonList(s: unknown): string[] {
  try {
    const a = JSON.parse(String(s ?? "[]"));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

export function rowToMail(r: Record<string, unknown>): MailRecord {
  return {
    id: String(r.id), db: String(r.db), dtUuid: String(r.dt_uuid), date: String(r.date), subject: String(r.subject),
    fromAddr: String(r.from_addr), fromName: String(r.from_name), to: jsonList(r.to_json), cc: jsonList(r.cc_json),
    threadId: String(r.thread_id), kind: String(r.kind) as MailKind,
  };
}

/** to_json ([{addr,name}] or strings) as "Name <addr>, ..." (same as rolodex toList) */
export function toList(j: unknown): string {
  try {
    const a = JSON.parse(String(j ?? "[]")) as unknown[];
    return a.map((x) => {
      if (typeof x === "string") return x;
      const o = x as { addr?: string; name?: string };
      return o.name && o.addr ? `${o.name} <${o.addr}>` : o.name || o.addr || "";
    }).filter(Boolean).join(", ");
  } catch { return ""; }
}

export function rowToHit(r: Record<string, unknown>, snippet: string, score: number): MailHit {
  return {
    mailId: String(r.id), dtUuid: String(r.dt_uuid), link: `x-devonthink-item://${r.dt_uuid}`, date: String(r.date),
    subject: String(r.subject), fromAddr: String(r.from_addr), fromName: String(r.from_name || r.from_addr || ""), to: toList(r.to_json),
    db: String(r.db), kind: String(r.kind) as MailKind,
    snippet: snippet.replace(/\s+/g, " ").slice(0, 300), score,
  };
}

/** Weight of the keyword share (fraction of query words found in the chunk text) in the rolodex score. */
export const KW_WEIGHT = 0.1;
/** Extra score for a keyword-source mail whose subject or sender address contains a query word. */
export const META_BOOST = 0.05;
/** Keyword-source cap: mails per AND / OR query (rolodex KEYWORD_CAP). */
export const KEYWORD_CAP = 200;

/** Query words usable as keyword terms: letters/digits, >= 3 chars, unique (rolodex keywordWords). */
export const keywordWords = (q: string): string[] => [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])];

export function metaBoost(ws: string[], subject: string, fromAddr: string): number {
  const s = `${subject} ${fromAddr}`.toLowerCase();
  return ws.some((w) => s.includes(w)) ? META_BOOST : 0;
}

/** One scored chunk candidate: the joined mail row, the chunk text/source, and its cosine similarity. */
export interface Cand { row: Record<string, unknown>; text: string; source: string; sim: number }

/** rolodex score: cosine + 0.1 x keyword share + (keyword-source mails only) subject/sender boost. */
export function rolodexScore(c: Cand, qw: string[], inKeywordSource: boolean): number {
  const lower = c.text.toLowerCase();
  const kw = qw.length ? qw.filter((w) => lower.includes(w)).length / qw.length : 0;
  return c.sim + KW_WEIGHT * kw + (inKeywordSource ? metaBoost(qw, String(c.row.subject ?? ""), String(c.row.from_addr ?? "")) : 0);
}

/** Best chunk per mail, sorted by score desc then date desc, top `limit`. Attachment hits get filename "" (the store fills it). */
export function rankCands(cands: Cand[], qw: string[], kwIds: Set<string>, limit: number, keywordOnly = false): MailHit[] {
  const best = new Map<string, MailHit>();
  for (const c of cands) {
    const id = String(c.row.id);
    if (keywordOnly && !kwIds.has(id) && !qw.some((w) => c.text.toLowerCase().includes(w))) continue; // no query vector: only literal matches
    const score = rolodexScore(c, qw, kwIds.has(id));
    const cur = best.get(id);
    if (!cur || score > cur.score) {
      const h = rowToHit(c.row, c.text, Math.round(score * 1000) / 1000);
      const m = /^attachment:(\d+)$/.exec(c.source);
      if (m) h.attachment = { seq: Number(m[1]), filename: "" };
      best.set(id, h);
    }
  }
  return [...best.values()].sort((x, y) => y.score - x.score || y.date.localeCompare(x.date)).slice(0, limit);
}

export const RRF_K = 60;

/** Reciprocal-rank fusion over ranked lists of mail ids; returns ids by descending fused score. */
export function rrf(lists: string[][], limit: number): { id: string; score: number }[] {
  const score = new Map<string, number>();
  for (const l of lists) l.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
  return [...score].map(([id, s]) => ({ id, score: s })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, limit);
}

/** Search words usable as keyword terms (letters/digits, unique, lowercased). */
export function queryTerms(q: string): string[] {
  return [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
}

export function vecToBlob(v: Float32Array): Buffer {
  const b = Buffer.alloc(v.length * 4);
  for (let i = 0; i < v.length; i++) b.writeFloatLE(v[i], i * 4);
  return b;
}

export function blobToVec(b: Buffer | Uint8Array | null | undefined): Float32Array | null {
  if (!b || b.byteLength === 0) return null;
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const v = new Float32Array(buf.byteLength / 4);
  for (let i = 0; i < v.length; i++) v[i] = buf.readFloatLE(i * 4);
  return v;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1;
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}

/** Pick the checked-in status fields common to both stores. */
export function finishStatus(
  base: { backend: "sqlite" | "postgres"; location: string; mails: number; chunks: number; embeddedChunks: number; mailsWithoutChunks: number; byKind: Record<string, number>; models: Record<string, number>; oldest: string; newest: string; implausibleDates: number; byDb: Record<string, number> },
  configuredModel: string,
) {
  return {
    ...base,
    missingChunks: base.chunks - base.embeddedChunks,
    configuredModel,
    modelMismatch: Object.keys(base.models).some((m) => m !== configuredModel),
  };
}
