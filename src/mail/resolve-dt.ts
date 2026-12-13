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
  return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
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

export const DT_CHUNK = 5000;
const DT_COLS = ["type", "name", "url", "date", "added", "path", "location"] as const;

const dbHead = (db: string): string => `${JXA_APP}
var dbName = ${jxaLiteral(db)};
var db = null;
var dbs = app.databases();
for (var i = 0; i < dbs.length; i++) { if (dbs[i].name() === dbName) { db = dbs[i]; break; } }
if (!db) throw new Error("Database not open: " + dbName);
var recs = db.contents;`;

/** Record count of one open database. */
export function dtCountScript(db: string): string {
  return `/*OP:resolve-dt-count*/ ${dbHead(db)}
JSON.stringify(recs.length);`;
}

/**
 * Bulk read of records [start, end) of one open database (one Apple event per property and chunk). A column that
 * fails is reported in `errors` instead of being silently emptied.
 */
export function dtExportScript(db: string, start = 0, end = DT_CHUNK): string {
  return `/*OP:resolve-dt*/ ${dbHead(db)}
var s = ${Math.trunc(start)}, e = ${Math.trunc(end)};
var sl = recs.byRange(recs.at(s), recs.at(e - 1));
var errors = {};
function col(n, f) { try { var v = f(); return Array.isArray(v) ? v : []; } catch (x) { errors[n] = String(x && x.message || x); return []; } }
function iso(a) { return a.map(function (d) { return d && d.toISOString ? d.toISOString() : ""; }); }
JSON.stringify({
  uuid: sl.uuid(),
  type: col("type", function () { return sl.recordType(); }),
  name: col("name", function () { return sl.name(); }),
  url: col("url", function () { return sl.url(); }),
  date: iso(col("date", function () { return sl.creationDate(); })),
  added: iso(col("added", function () { return sl.additionDate(); })),
  path: col("path", function () { return sl.path(); }),
  location: col("location", function () { return sl.location(); }),
  errors: errors
});`;
}

interface DtCols { uuid: string[]; type?: string[]; name?: string[]; url?: string[]; date?: string[]; added?: string[]; path?: string[]; location?: string[]; errors?: Record<string, string> }

export function zipDt(db: string, c: DtCols): DtRec[] {
  const out: DtRec[] = [];
  for (let i = 0; i < c.uuid.length; i++) {
    if (c.type && c.type[i] !== undefined && c.type[i] !== "email") continue;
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
  /** per database: export column -> first error (column came back empty) */
  columnErrors: Record<string, Record<string, string>>;
}

export function formatResolve(r: ResolveReport): string[] {
  const kv = (o: Record<string, number>): string => Object.entries(o).map(([k, n]) => `${k}=${n}`).join(", ") || "-";
  return [
    `rows without dt link: ${r.candidates}`,
    `${r.executed ? "linked" : "would link"}: ${r.resolved} (by ${kv(r.byHow)}; db ${kv(r.byDb)})`,
    `unresolved (left as is): ${r.unresolved}`,
    `records with url: ${Object.values(r.urlByDb).reduce((a, b) => a + b, 0)} (${kv(r.urlByDb)})`,
    `records with url msgid: ${Object.values(r.msgidByDb).reduce((a, b) => a + b, 0)} (${kv(r.msgidByDb)})`,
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
      const run = (script: string): string => executor.run(script, { timeoutMs: 30 * 60_000 }).stdout.trim();
      const total = Number(JSON.parse(run(dtCountScript(n)) || "0"));
      let urls = 0, msgids = 0;
      for (let at = 0; at < total; at += DT_CHUNK) {
        const cols = JSON.parse(run(dtExportScript(n, at, Math.min(total, at + DT_CHUNK))) || "null") as DtCols | null;
        if (!cols) continue;
        for (const [k, msg] of Object.entries(cols.errors ?? {})) (columnErrors[n] ??= {})[k] ??= msg;
        const recs = zipDt(n, cols);
        urls += recs.filter((r) => r.url).length;
        msgids += recs.filter((r) => messageIdFromUrl(r.url)).length;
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
  const rep: ResolveReport = { executed: o.execute, candidates: 0, resolved: 0, unresolved: 0, byHow: {}, byDb: {}, urlByDb, msgidByDb, failedDbs, columnErrors };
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
      if (!hit) { rep.unresolved++; continue; }
      rep.resolved++;
      rep.byHow[hit.how] = (rep.byHow[hit.how] ?? 0) + 1;
      rep.byDb[hit.rec.db] = (rep.byDb[hit.rec.db] ?? 0) + 1;
      links.push({ id: m.id, db: hit.rec.db, dtUuid: hit.rec.uuid, dtDatabase: hit.rec.db, dtPath: hit.rec.path, dtLocation: hit.rec.location, at });
    }
    if (o.execute && links.length) await store.setDtLinks(links);
  }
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
