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

/** Bulk read of the email records of one open database (one Apple event per property). */
export function dtExportScript(db: string): string {
  return `/*OP:resolve-dt*/ ${JXA_APP}
var dbName = ${jxaLiteral(db)};
var db = null;
var dbs = app.databases();
for (var i = 0; i < dbs.length; i++) { if (dbs[i].name() === dbName) { db = dbs[i]; break; } }
if (!db) throw new Error("Database not open: " + dbName);
var recs = db.contents;
function col(f) { try { var v = f(); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
function iso(a) { return a.map(function (d) { return d && d.toISOString ? d.toISOString() : ""; }); }
JSON.stringify({
  uuid: col(function () { return recs.uuid(); }),
  type: col(function () { return recs.recordType(); }),
  name: col(function () { return recs.name(); }),
  url: col(function () { return recs.url(); }),
  date: iso(col(function () { return recs.creationDate(); })),
  added: iso(col(function () { return recs.additionDate(); })),
  path: col(function () { return recs.path(); }),
  location: col(function () { return recs.location(); })
});`;
}

interface DtCols { uuid: string[]; type?: string[]; name?: string[]; url?: string[]; date?: string[]; added?: string[]; path?: string[]; location?: string[] }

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
}

export function formatResolve(r: ResolveReport): string[] {
  const kv = (o: Record<string, number>): string => Object.entries(o).map(([k, n]) => `${k}=${n}`).join(", ") || "-";
  return [
    `rows without dt link: ${r.candidates}`,
    `${r.executed ? "linked" : "would link"}: ${r.resolved} (by ${kv(r.byHow)}; db ${kv(r.byDb)})`,
    `unresolved (left as is): ${r.unresolved}`,
    `records with url: ${Object.values(r.urlByDb).reduce((a, b) => a + b, 0)} (${kv(r.urlByDb)})`,
    `records with url msgid: ${Object.values(r.msgidByDb).reduce((a, b) => a + b, 0)} (${kv(r.msgidByDb)})`,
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
  for (const n of names) {
    try {
      const cols = JSON.parse(executor.run(dtExportScript(n), { timeoutMs: 30 * 60_000 }).stdout.trim() || "null") as DtCols | null;
      if (cols) {
        const recs = zipDt(n, cols);
        urlByDb[n] = recs.filter((r) => r.url).length;
        msgidByDb[n] = recs.filter((r) => messageIdFromUrl(r.url)).length;
        idx.add(recs);
      }
      o.log?.(`resolve-dt: ${n}: ${idx.size} records indexed so far`);
    } catch (e) {
      failedDbs.push(n);
      o.log?.(`resolve-dt: ${n}: export failed, skipped: ${String((e as Error).message ?? e).slice(0, 160)}`);
    }
  }
  const rep: ResolveReport = { executed: o.execute, candidates: 0, resolved: 0, unresolved: 0, byHow: {}, byDb: {}, urlByDb, msgidByDb, failedDbs };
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
