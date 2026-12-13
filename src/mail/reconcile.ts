/**
 * mail/reconcile.ts — keep the index in step with DEVONthink after records are moved, trashed or de-duplicated
 * by the operator's archive script (the incremental sync only sees new addition dates).
 *
 * 1. Rows with a dt_uuid are re-read by uuid in small batches: record moved -> db/dt_database/dt_location/dt_path
 *    updated; record in a trash group or gone -> row deleted with chunks/body. Rows whose database is not open
 *    are left alone (a closed database must never look like "gone").
 * 2. One row per mail: rows sharing a Message-ID (bracketed `<X>` id, or the id in the record url) or a dt_uuid are
 *    merged: keep the row whose record exists outside the trash, prefer a mail database over Eingang.
 *
 * `devon mail-reconcile [--execute] [--db NAME ...] [--days N]` runs it once over the whole index (dry-run default).
 */
import type { JxaExecutor } from "../jxa/executor.js";
import { JXA_APP } from "../jxa/helpers.js";
import { resolveDbName } from "./common.js";
import { listOpenDatabases } from "./ingest.js";
import { messageIdFromUrl } from "./resolve-dt.js";
import type { DtLink, MailStore, ReconRow, ReconScope } from "./types.js";

export const RECONCILE_DAYS = 30;
export const INBOX_DB = "Eingang";
const READ_BATCH = 100;
const PAGE = 1000;

export interface LiveRec {
  database: string;
  location: string;
  path: string;
  url: string;
  trash: boolean;
}

/** Look records up by uuid across the open databases; null = not found. */
export function reconcileReadScript(uuids: string[]): string {
  return `/*OP:reconcile-read*/ ${JXA_APP}
var uuids = ${JSON.stringify(uuids)};
function s(f) { try { return String(f() || ""); } catch (e) { return ""; } }
var open = app.databases().map(function (d) { return d.name(); });
var recs = {};
for (var i = 0; i < uuids.length; i++) {
  var u = uuids[i], r = null;
  try { r = app.getRecordWithUuid(u); } catch (e) { r = null; }
  if (!r) { recs[u] = null; continue; }
  var loc = s(function () { return r.location(); });
  var tn = "Trash";
  try { tn = r.database().trashGroup().name(); } catch (e) {}
  var trash = loc.indexOf("/Trash/") === 0 || loc === "/Trash" || loc.indexOf("/" + tn + "/") === 0 || loc === "/" + tn;
  recs[u] = { database: s(function () { return r.database().name(); }), location: loc, path: s(function () { return r.path(); }), url: s(function () { return r.url(); }), trash: trash };
}
JSON.stringify({ open: open, recs: recs });`;
}

export interface ReconcileReport {
  executed: boolean;
  checked: number;
  moved: number;
  /** location fields filled for rows that had none */
  filled: number;
  trashed: number;
  gone: number;
  duplicates: number;
  /** rows not checked: database not open, or the read failed */
  skipped: number;
  errors: string[];
  stoppedBy?: "deadline";
}

export function newReconcileReport(executed: boolean): ReconcileReport {
  return { executed, checked: 0, moved: 0, filled: 0, trashed: 0, gone: 0, duplicates: 0, skipped: 0, errors: [] };
}

export function formatReconcile(r: ReconcileReport): string {
  return `${r.executed ? "" : "would: "}moved ${r.moved}, trashed/gone ${r.trashed + r.gone} (trashed ${r.trashed}, gone ${r.gone}), duplicates merged ${r.duplicates}; checked ${r.checked}, skipped ${r.skipped}`;
}

const stripB = (s: string): string => s.trim().replace(/^<|>$/g, "");
const isBracketed = (id: string): boolean => /^<.+>$/.test(id.trim());
const mailDb = (n: string): boolean => /mail/i.test(n);

class Dsu {
  private p = new Map<string, string>();
  find(x: string): string {
    let r = x;
    while ((this.p.get(r) ?? r) !== r) r = this.p.get(r)!;
    this.p.set(x, r);
    return r;
  }
  union(a: string, b: string): void { this.p.set(this.find(a), this.find(b)); }
}

interface Live { row: ReconRow; db: string; msg: string }

export interface ReconcileOpts {
  execute: boolean;
  /** restrict to these databases (+ alwaysDbs); undefined = every row with a dt_uuid */
  dbs?: string[];
  alwaysDbs?: string[];
  /** only rows added/modified in the last N days (dbs scope only) */
  days?: number;
  now?: () => Date;
  deadline?: number;
  log?: (m: string) => void;
}

export async function reconcileIndex(store: MailStore, executor: JxaExecutor, o: ReconcileOpts): Promise<ReconcileReport> {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? ((): void => {});
  const rep = newReconcileReport(o.execute);
  const scope: ReconScope = {};
  if (o.dbs) {
    scope.dbs = o.dbs;
    scope.alwaysDbs = o.alwaysDbs ?? [];
    if (o.days !== undefined) scope.since = new Date(now().getTime() - o.days * 86_400_000).toISOString();
  }
  const live: Live[] = [];
  const dead: string[] = [];
  let open: Set<string> | undefined;
  let after = "";
  scan: for (;;) {
    const page = await store.reconcilePage(after, PAGE, scope);
    if (!page.length) break;
    after = page[page.length - 1]!.id;
    for (let i = 0; i < page.length; i += READ_BATCH) {
      if (o.deadline !== undefined && Date.now() > o.deadline) { rep.stoppedBy = "deadline"; break scan; }
      const batch = page.slice(i, i + READ_BATCH);
      let res: { open: string[]; recs: Record<string, LiveRec | null> };
      try {
        res = JSON.parse(executor.run(reconcileReadScript([...new Set(batch.map((r) => r.dtUuid))]), { timeoutMs: 120_000 }).stdout.trim() || "null") as typeof res;
        if (!res || typeof res.recs !== "object") throw new Error("empty answer");
      } catch (e) {
        rep.skipped += batch.length;
        const m = String((e as Error).message ?? e).split("\n")[0]!.slice(0, 160);
        if (rep.errors.length < 5) rep.errors.push(m);
        log(`reconcile: read failed, ${batch.length} rows skipped: ${m}`);
        continue;
      }
      open = new Set(res.open);
      const links: DtLink[] = [];
      const at = now().toISOString();
      for (const row of batch) {
        const have = resolveDbName(row.db, row.dtDatabase);
        const rec = res.recs[row.dtUuid];
        if (rec === undefined || (!rec && !open.has(have))) { rep.skipped++; continue; }
        rep.checked++;
        if (!rec) { rep.gone++; dead.push(row.id); continue; }
        if (rec.trash) { rep.trashed++; dead.push(row.id); continue; }
        const dbChanged = !!rec.database && rec.database !== have;
        const locChanged = !!rec.location && rec.location !== row.dtLocation;
        if (dbChanged || (locChanged && row.dtLocation)) rep.moved++;
        else if (locChanged) rep.filled++;
        if (dbChanged || locChanged) {
          links.push({ id: row.id, db: rec.database || have, dtUuid: row.dtUuid, dtDatabase: rec.database || have, dtPath: rec.path || row.dtPath, dtLocation: rec.location || row.dtLocation, at });
        }
        live.push({ row: { ...row, db: rec.database || have }, db: rec.database || have, msg: (messageIdFromUrl(rec.url) || (isBracketed(row.id) ? stripB(row.id) : "")).toLowerCase() });
      }
      if (o.execute && links.length) await store.setDtLinks(links);
    }
    log(`reconcile: ${rep.checked} checked, ${rep.moved} moved, ${rep.trashed + rep.gone} trashed/gone`);
  }
  if (o.execute && dead.length) await store.deleteMails(dead);

  // one row per mail: group verified live rows by Message-ID / dt_uuid, pull in `<X>` rows outside the scan
  const liveIds = new Set(live.map((l) => l.row.id));
  const extraIds = [...new Set(live.filter((l) => l.msg).flatMap((l) => [`<${l.msg}>`, l.msg]))].filter((i) => !liveIds.has(i));
  const extra = new Map<string, ReconRow>();
  for (let i = 0; i < extraIds.length; i += 1000) for (const r of await store.rowsByIds(extraIds.slice(i, i + 1000))) if (!dead.includes(r.id)) extra.set(r.id, r);
  const all = new Map<string, { row: ReconRow; verified: boolean; db: string }>();
  for (const l of live) all.set(l.row.id, { row: l.row, verified: true, db: l.db });
  for (const r of extra.values()) all.set(r.id, { row: r, verified: false, db: resolveDbName(r.db, r.dtDatabase) });
  const dsu = new Dsu();
  for (const l of live) {
    if (l.msg) dsu.union(l.row.id, `m:${l.msg}`);
    dsu.union(l.row.id, `u:${l.row.dtUuid}`);
  }
  for (const r of extra.values()) {
    dsu.union(r.id, `m:${stripB(r.id).toLowerCase()}`);
    if (r.dtUuid) dsu.union(r.id, `u:${r.dtUuid}`);
  }
  const groups = new Map<string, string[]>();
  for (const id of all.keys()) { const k = dsu.find(id); (groups.get(k) ?? groups.set(k, []).get(k)!).push(id); }
  const drop: string[] = [];
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    const rank = (id: string): [number, number, number] => {
      const a = all.get(id)!;
      return [a.verified ? 1 : 0, mailDb(a.db) ? 1 : 0, !isBracketed(id) && id === a.row.dtUuid ? 1 : 0];
    };
    ids.sort((x, y) => {
      const a = rank(x), b = rank(y);
      for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i]! - a[i]!;
      return x < y ? -1 : 1;
    });
    if (!all.get(ids[0]!)!.verified) continue;
    drop.push(...ids.slice(1));
  }
  rep.duplicates = drop.length;
  if (o.execute && drop.length) await store.deleteMails(drop);
  return rep;
}

export async function runReconcileCli(
  argv: string[], open: () => Promise<MailStore>, executor: JxaExecutor,
  out: (l: string) => void = (l) => process.stdout.write(l + "\n"),
): Promise<number> {
  const dbs: string[] = [];
  let days: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--db" && argv[i + 1]) dbs.push(argv[++i]!);
    else if (argv[i] === "--days") { const v = parseInt(argv[++i] ?? "", 10); if (Number.isFinite(v) && v > 0) days = v; }
  }
  const execute = argv.includes("--execute");
  const store = await open();
  try {
    const rep = await reconcileIndex(store, executor, { execute, dbs: dbs.length || days !== undefined ? (dbs.length ? dbs : listOpenDatabases(executor)) : undefined, days, log: out });
    out(formatReconcile(rep));
    for (const e of rep.errors) out(`error: ${e}`);
    if (!execute) out("DRY-RUN: nothing written; re-run with --execute.");
    return rep.errors.length && !rep.checked ? 1 : 0;
  } finally { await store.close(); }
}
