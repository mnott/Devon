/**
 * mail/resolve-dt.ts — `devon mail-resolve-dt [--execute]`: index rows with an empty dt_uuid (e.g. rows
 * indexed from DevonThinkMail's Files.noindex/eml shards) are matched to their DEVONthink record in the open
 * databases. Rules, in order: uuid (also the bracketed "<id>" form), Message-ID in the record URL, then the
 * normalised subject within a +-7 day window (creation or addition date). Dry-run by default.
 */
import type { JxaExecutor } from "../jxa/executor.js";
import { JXA_APP } from "../jxa/helpers.js";
import { jxaLiteral } from "../jxa/escape.js";
import { listOpenDatabases } from "./ingest.js";
import { isEmailRecord, JXA_IS_EMAIL } from "./email-filter.js";
import type { DtLink, MailRecord, MailStore } from "./types.js";

/** One DEVONthink email record as exported per database. */
export interface DtRec {
  db: string;
  uuid: string;
  name: string;
  url: string;
  /** creation date (ISO) */
  date: string;
  /** addition date (ISO) */
  added: string;
  path: string;
  location: string;
}

export const DATE_WINDOW_MS = 7 * 86_400_000;
const PREFIX = /^\s*(?:(?:re|aw|fw|fwd|wg|antw|sv|tr)\s*(?::|-|–)\s*)+/i;

const stripBrackets = (s: string): string => s.trim().replace(/^<|>$/g, "");
const mailDb = (n: string): boolean => /mail/i.test(n);

/** Subject/name key: reply prefixes dropped (":" or " -" form), ":" / "-" / dots / spaces collapsed, lowercased. */
export function normSubject(s: string): string {
  let t = s.trim();
  for (let prev = ""; prev !== t;) { prev = t; t = t.replace(PREFIX, ""); }
  return t.toLowerCase().replace(/&/g, "u").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * Message-ID in a record URL. mailto: reply links carry the mail's own id in the `in-reply-to` query
 * parameter (`references` is ignored); message:%3C…%3E and plain <…> forms are kept.
 */
export function messageIdFromUrl(url: string): string {
  if (!url) return "";
  const dec = (v: string): string => { try { return decodeURIComponent(v); } catch { return v; } };
  if (/^mailto:/i.test(url.trim())) {
    const q = url.indexOf("?");
    if (q < 0) return "";
    for (const part of url.slice(q + 1).split("&")) {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq).toLowerCase() === "in-reply-to") {
        const m = /<([^<>\s]+)>/.exec(dec(part.slice(eq + 1)));
        return m ? m[1]! : stripBrackets(dec(part.slice(eq + 1)).split(/\s+/)[0] ?? "");
      }
    }
    return "";
  }
  const u = dec(url);
  const m = /<([^<>\s]+)>/.exec(u) ?? /^message:\/\/(.+)$/i.exec(u);
  return m ? stripBrackets(m[1]!) : "";
}

export class DtMatcher {
  private byUuid = new Map<string, DtRec>();
  private byMsg = new Map<string, DtRec>();
  private byName = new Map<string, DtRec[]>();
  size = 0;

  private put(m: Map<string, DtRec>, k: string, r: DtRec): void {
    if (!k) return;
    const o = m.get(k);
    if (!o || (!mailDb(o.db) && mailDb(r.db))) m.set(k, r);
  }

  add(recs: DtRec[]): void {
    for (const r of recs) {
      this.size++;
      this.put(this.byUuid, stripBrackets(r.uuid), r);
      this.put(this.byMsg, messageIdFromUrl(r.url), r);
      const k = normSubject(r.name);
      if (k) { const l = this.byName.get(k); if (l) l.push(r); else this.byName.set(k, [r]); }
    }
  }

  match(m: Pick<MailRecord, "id" | "subject" | "date" | "fromAddr">): { rec: DtRec; how: "uuid" | "url" | "name" } | undefined {
    const id = stripBrackets(m.id);
    const a = this.byUuid.get(id); if (a) return { rec: a, how: "uuid" };
    const b = this.byMsg.get(id); if (b) return { rec: b, how: "url" };
    const key = normSubject(m.subject);
    const t = Date.parse(m.date);
    if (!key || isNaN(t)) return undefined;
    const dist = (r: DtRec): number => {
      const ds = [Date.parse(r.date), Date.parse(r.added)].filter((d) => !isNaN(d)).map((d) => Math.abs(d - t));
      return ds.length ? Math.min(...ds) : Infinity;
    };
    const cands = (this.byName.get(key) ?? []).filter((r) => dist(r) <= DATE_WINDOW_MS);
    if (!cands.length) return undefined;
    const score = (r: DtRec): number => (mailDb(r.db) ? 1 : 0);
    cands.sort((x, y) => score(y) - score(x) || dist(x) - dist(y));
    return { rec: cands[0]!, how: "name" };
  }
}

export const SEARCH_BATCH = 100;

const dbHead = (db: string): string => `${JXA_APP}
var dbName = ${jxaLiteral(db)};
var db = null;
var dbs = app.databases();
for (var i = 0; i < dbs.length; i++) { if (dbs[i].name() === dbName) { db = dbs[i]; break; } }
if (!db) throw new Error("Database not open: " + dbName);
var recs = db.contents;`;

/**
 * Bulk read of the records of one open database (one Apple event per property; whole columns, DEVONthink does not
 * support byRange on record lists). A column that fails is reported in `errors` instead of being silently emptied.
 */
export function dtExportScript(db: string): string {
  return `/*OP:resolve-dt*/ ${dbHead(db)}
var errors = {};
function col(n, f) { try { var v = f(); return Array.isArray(v) ? v : []; } catch (x) { errors[n] = String(x && x.message || x); return []; } }
function iso(a) { return a.map(function (d) { return d && d.toISOString ? d.toISOString() : ""; }); }
JSON.stringify({
  uuid: recs.uuid(),
  type: col("type", function () { return recs.recordType(); }),
  kind: col("kind", function () { return recs.kind(); }),
  name: col("name", function () { return recs.name(); }),
  url: col("url", function () { return recs.url(); }),
  date: iso(col("date", function () { return recs.creationDate(); })),
  added: iso(col("added", function () { return recs.additionDate(); })),
  path: col("path", function () { return recs.path(); }),
  location: col("location", function () { return recs.location(); }),
  errors: errors
});`;
}

/** Minimum length of the Message-ID local part for a url search (shorter ones match too much). */
export const MIN_LOCAL_LEN = 8;
export const localPart = (id: string): string => { const t = stripBrackets(id); const i = t.indexOf("@"); return i >= 0 ? t.slice(0, i) : t; };

/**
 * One DEVONthink search per Message-ID: `url:~<local part before "@">` (DEVONthink tokenises at "@" / "%40", so the
 * full id never matches). Returns id -> all email hits with their url; the caller picks the exact one.
 */
export function dtSearchScript(ids: string[], dbNames: string[]): string {
  return `/*OP:resolve-dt-search*/ ${JXA_APP}
var ids = ${jxaLiteral(ids)};
var names = ${jxaLiteral(dbNames)};
var dbs = app.databases(), sel = [];
for (var i = 0; i < dbs.length; i++) { if (names.indexOf(dbs[i].name()) >= 0) sel.push(dbs[i]); }
function s(f) { try { return String(f() || ""); } catch (e) { return ""; } }
${JXA_IS_EMAIL}
var errs = [];
function find(q) {
  var hits = [];
  for (var j = 0; j < sel.length; j++) {
    var r = [];
    try { r = app.search(q, { in: sel[j].root() }) || []; } catch (e) { errs.push(String(e && e.message || e)); r = []; }
    for (var k = 0; k < r.length; k++) {
      var rec = r[k];
      var t = s(function () { return rec.recordType(); });
      var k2 = s(function () { return rec.kind(); });
      var u = s(function () { return rec.url(); });
      if (!isEmail(t, k2, u)) continue;
      hits.push({ uuid: s(function () { return rec.uuid(); }), database: sel[j].name(), url: u, path: s(function () { return rec.path(); }), location: s(function () { return rec.location(); }) });
    }
  }
  return hits;
}
var out = {};
for (var n = 0; n < ids.length; n++) {
  var id = ids[n], at = id.indexOf("@");
  var h = find("url:~" + (at >= 0 ? id.slice(0, at) : id));
  if (h.length) out[id] = h;
}
JSON.stringify({ hits: out, errors: errs });`;
}

/** Accept only hits whose url carries exactly this Message-ID; several -> prefer a mail database, else none. */
export function pickExact(id: string, hits: (DtSearchHit & { url?: string })[]): DtSearchHit | undefined {
  const want = stripBrackets(id).toLowerCase();
  const ex = hits.filter((h) => h.uuid && messageIdFromUrl(h.url ?? "").toLowerCase() === want);
  if (ex.length <= 1) return ex[0];
  const m = ex.filter((h) => mailDb(h.database));
  return m.length === 1 ? m[0] : undefined;
}

export interface DtSearchHit { uuid: string; database: string; path: string; location: string }

interface DtCols { uuid: string[]; type?: string[]; kind?: string[]; name?: string[]; url?: string[]; date?: string[]; added?: string[]; path?: string[]; location?: string[]; errors?: Record<string, string> }

export function zipDt(db: string, c: DtCols): DtRec[] {
  const out: DtRec[] = [];
  for (let i = 0; i < c.uuid.length; i++) {
    if (!isEmailRecord({ type: c.type?.[i], kind: c.kind?.[i], url: c.url?.[i] })) continue;
    out.push({ db, uuid: c.uuid[i]!, name: c.name?.[i] ?? "", url: c.url?.[i] ?? "", date: c.date?.[i] ?? "", added: c.added?.[i] ?? "", path: c.path?.[i] ?? "", location: c.location?.[i] ?? "" });
  }
  return out;
}

export interface ResolveReport {
  executed: boolean;
  candidates: number;
  resolved: number;
  unresolved: number;
  byHow: Record<string, number>;
  byDb: Record<string, number>;
  /** records per database with a non-empty url / with a Message-ID in the url */
  urlByDb: Record<string, number>;
  msgidByDb: Record<string, number>;
  failedDbs: string[];
  /** rows tried by url search / linked by it */
  searched: number;
  searchHits: number;
  /** per database: export column -> first error (column came back empty) */
  columnErrors: Record<string, Record<string, string>>;
  /** url search errors (search threw for a database) */
  searchErrors: string[];
}

export function formatResolve(r: ResolveReport): string[] {
  const kv = (o: Record<string, number>): string => Object.entries(o).map(([k, n]) => `${k}=${n}`).join(", ") || "-";
  return [
    `rows without dt link: ${r.candidates}`,
    `${r.executed ? "linked" : "would link"}: ${r.resolved} (by ${kv(r.byHow)}; db ${kv(r.byDb)})`,
    `unresolved (left as is): ${r.unresolved}`,
    `records with url: ${Object.values(r.urlByDb).reduce((a, b) => a + b, 0)} (${kv(r.urlByDb)})`,
    `records with url msgid: ${Object.values(r.msgidByDb).reduce((a, b) => a + b, 0)} (${kv(r.msgidByDb)})`,
    `url search: ${r.searched} rows searched, ${r.searchHits} found`,
    ...(r.searchErrors.length ? [`url search errors: ${r.searchErrors.length} (first: ${r.searchErrors[0]})`] : []),
    ...Object.entries(r.columnErrors).flatMap(([db, c]) => Object.entries(c).map(([k, e]) => `column ${k} failed for ${db}: ${e}`)),
    ...(r.failedDbs.length ? [`databases that failed to export: ${r.failedDbs.join(", ")}`] : []),
    ...(r.executed ? [] : ["DRY-RUN: nothing written; re-run with --execute."]),
  ];
}

export async function resolveDtLinks(
  store: MailStore, executor: JxaExecutor,
  o: { execute: boolean; databases?: string[]; now?: () => Date; log?: (s: string) => void },
): Promise<ResolveReport> {
  const now = o.now ?? (() => new Date());
  const names = o.databases ?? listOpenDatabases(executor);
  // mail databases first: DevonThinkMail wins over a Global Inbox copy
  names.sort((a, b) => Number(mailDb(b)) - Number(mailDb(a)));
  const idx = new DtMatcher();
  const failedDbs: string[] = [];
  const urlByDb: Record<string, number> = {};
  const msgidByDb: Record<string, number> = {};
  const columnErrors: Record<string, Record<string, string>> = {};
  for (const n of names) {
    try {
      const cols = JSON.parse(executor.run(dtExportScript(n), { timeoutMs: 30 * 60_000 }).stdout.trim() || "null") as DtCols | null;
      let urls = 0, msgids = 0;
      if (cols) {
        for (const [k, msg] of Object.entries(cols.errors ?? {})) (columnErrors[n] ??= {})[k] ??= msg;
        const recs = zipDt(n, cols);
        urls = recs.filter((r) => r.url).length;
        msgids = recs.filter((r) => messageIdFromUrl(r.url)).length;
        idx.add(recs);
      }
      urlByDb[n] = urls;
      msgidByDb[n] = msgids;
      o.log?.(`resolve-dt: ${n}: ${idx.size} records indexed so far`);
    } catch (e) {
      failedDbs.push(n);
      o.log?.(`resolve-dt: ${n}: export failed, skipped: ${String((e as Error).message ?? e).slice(0, 160)}`);
    }
  }
  const rep: ResolveReport = { executed: o.execute, candidates: 0, resolved: 0, unresolved: 0, byHow: {}, byDb: {}, urlByDb, msgidByDb, failedDbs, columnErrors, searched: 0, searchHits: 0, searchErrors: [] };
  const misses: MailRecord[] = [];
  const stamp = now().toISOString();
  let after = "";
  for (;;) {
    const page = await store.unlinkedPage(after, 1000);
    if (!page.length) break;
    after = page[page.length - 1]!.id;
    const links: DtLink[] = [];
    const at = now().toISOString();
    for (const m of page) {
      rep.candidates++;
      const hit = idx.match(m);
      if (!hit) { misses.push(m); continue; }
      rep.resolved++;
      rep.byHow[hit.how] = (rep.byHow[hit.how] ?? 0) + 1;
      rep.byDb[hit.rec.db] = (rep.byDb[hit.rec.db] ?? 0) + 1;
      links.push({ id: m.id, db: hit.rec.db, dtUuid: hit.rec.uuid, dtDatabase: hit.rec.db, dtPath: hit.rec.path, dtLocation: hit.rec.location, at });
    }
    if (o.execute && links.length) await store.setDtLinks(links);
  }
  // per-row DEVONthink url search for what the in-memory matcher missed
  const searchDbs = names.filter((n) => mailDb(n) && !failedDbs.includes(n));
  const ids = [...new Set(misses.map((m) => stripBrackets(m.id)).filter((i) => localPart(i).length >= MIN_LOCAL_LEN))];
  const found = new Map<string, DtSearchHit>();
  if (searchDbs.length) {
    for (let i = 0; i < ids.length; i += SEARCH_BATCH) {
      try {
        const res = JSON.parse(executor.run(dtSearchScript(ids.slice(i, i + SEARCH_BATCH), searchDbs), { timeoutMs: 30 * 60_000 }).stdout.trim() || "{}") as { hits?: Record<string, (DtSearchHit & { url?: string })[]>; errors?: string[] };
        for (const [k, hs] of Object.entries(res.hits ?? {})) { const h = Array.isArray(hs) ? pickExact(k, hs) : undefined; if (h) found.set(k, h); }
        for (const e of res.errors ?? []) rep.searchErrors.push(e);
      } catch (e) {
        rep.searchErrors.push(String((e as Error).message ?? e).slice(0, 160));
        o.log?.(`resolve-dt: url search batch ${i / SEARCH_BATCH} failed: ${String((e as Error).message ?? e).slice(0, 160)}`);
      }
      o.log?.(`resolve-dt: url search ${Math.min(ids.length, i + SEARCH_BATCH)}/${ids.length}, ${found.size} found`);
    }
    rep.searched = ids.length;
  }
  const links: DtLink[] = [];
  for (const m of misses) {
    const h = found.get(stripBrackets(m.id));
    if (!h) { rep.unresolved++; continue; }
    rep.resolved++; rep.searchHits++;
    rep.byHow["url-search"] = (rep.byHow["url-search"] ?? 0) + 1;
    rep.byDb[h.database] = (rep.byDb[h.database] ?? 0) + 1;
    links.push({ id: m.id, db: h.database, dtUuid: h.uuid, dtDatabase: h.database, dtPath: h.path, dtLocation: h.location, at: stamp });
  }
  if (o.execute && links.length) await store.setDtLinks(links);
  return rep;
}

export async function runResolveDtCli(
  argv: string[], open: () => Promise<MailStore>, executor: JxaExecutor,
  out: (l: string) => void = (l) => process.stdout.write(l + "\n"),
): Promise<number> {
  const store = await open();
  try {
    for (const l of formatResolve(await resolveDtLinks(store, executor, { execute: argv.includes("--execute"), log: out }))) out(l);
    return 0;
  } finally { await store.close(); }
}
