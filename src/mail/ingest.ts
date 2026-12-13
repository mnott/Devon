/**
 * mail/ingest.ts — read mail records from DEVONthink (JXA) into the mail index.
 *
 * Only OPEN databases are read by default. Closed archive databases are touched
 * only when listed explicitly in `archives`: opened one at a time, ingested,
 * and closed again (only if we opened them), even on error.
 */

import { openSync, readSync, closeSync } from "node:fs";
import type { JxaExecutor } from "../jxa/executor.js";
import { JXA_APP } from "../jxa/helpers.js";
import { jxaLiteral } from "../jxa/escape.js";
import { parseHeaders, decodeEncodedWords } from "../tools/custom/parse-eml-headers.js";
import type { Embedder, MailChunkInput, MailKind, MailRecord, MailStore } from "./types.js";
import { classifyKind } from "./kind.js";
import { chunkText, cleanBody } from "./chunker.js";
import { INBOX_DB, RECONCILE_DAYS, reconcileIndex, type ReconcileReport } from "./reconcile.js";

export interface Cursor {
  /** ISO added date of the last ingested record */
  added: string;
  uuid: string;
  /**
   * Newest-first walk in progress: everything <= (added, uuid) is done, plus the range
   * [floor, top]. Records above top (new) and below floor (backlog) are still to do.
   */
  top?: { added: string; uuid: string };
  floor?: { added: string; uuid: string };
}

type Pos = { added: string; uuid: string };
function cmpPos(a: Pos, b: Pos): number {
  return a.added < b.added ? -1 : a.added > b.added ? 1 : a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0;
}

/** One mail record as returned by the JXA batch script. */
export interface RawMail {
  uuid: string;
  /** ISO date the record was added to DEVONthink */
  added: string;
  /** ISO creation/mail date from DEVONthink (fallback for the Date header) */
  date?: string;
  name?: string;
  /** file path of the .eml (headers are read from it when rawHeaders is absent) */
  path?: string;
  rawHeaders?: string;
  text: string;
}

export interface ParsedMail {
  record: MailRecord;
  body: string;
  cursor: Cursor;
}

const BATCH_DEFAULT = 200;
const EMBED_BATCH = 16;
const BODY_CAP = 200_000;
const NO_CHUNK_KINDS: MailKind[] = ["list", "bulk", "notification", "calendar"];

// ---------------------------------------------------------------- JXA

export function listOpenDatabasesScript(): string {
  return `/*OP:list-dbs*/ ${JXA_APP}
JSON.stringify(app.databases().map(function (d) { return d.name(); }));`;
}

/** Reachability probe: a trivial Apple event, run before any long bulk read. */
export function probeScript(): string {
  return `/*OP:probe*/ ${JXA_APP}
app.name();`;
}

export const PROBE_TIMEOUT_MS = 15_000;
export const UNREACHABLE_MSG = "DEVONthink not reachable from this process (launchd/AppleEvents)";

/** Returns an error message when DEVONthink does not answer within the timeout, else undefined. */
export function probeDevonthink(executor: JxaExecutor, timeoutMs = PROBE_TIMEOUT_MS): string | undefined {
  try {
    executor.run(probeScript(), { timeoutMs });
    return undefined;
  } catch (e) {
    return `${UNREACHABLE_MSG}: ${errMsg(e).split("\n")[0].slice(0, 200)}`;
  }
}

export function openArchiveScript(path: string): string {
  return `/*OP:open-archive*/ ${JXA_APP}
var p = ${jxaLiteral(path)};
var was = null, opened = null;
var dbs = app.databases();
for (var i = 0; i < dbs.length; i++) { if (dbs[i].path() === p) { was = dbs[i].name(); break; } }
if (was === null) { opened = app.openDatabase(p); }
JSON.stringify({ name: was !== null ? was : opened.name(), wasOpen: was !== null });`;
}

export function closeDatabaseScript(name: string): string {
  return `/*OP:close-db*/ ${JXA_APP}
var n = ${jxaLiteral(name)};
var dbs = app.databases();
for (var i = 0; i < dbs.length; i++) { if (dbs[i].name() === n) { dbs[i].close(); break; } }
JSON.stringify({ closed: n });`;
}

/** Whole-array property columns of one database (one Apple event per property, not per record). */
export interface IndexColumns {
  uuid: string[];
  type?: string[];
  added?: string[];
  date?: string[];
  name?: string[];
  path?: string[];
}

/**
 * Enumerate a database with one bulk read per property (`db.contents.uuid()` ...), like
 * rolodex tools/dt-mail-bulk.jxa. Per-record Apple events on ~150k records take hours.
 */
export function mailIndexScript(db: string): string {
  return `/*OP:mail-index*/ ${JXA_APP}
var dbName = ${jxaLiteral(db)};
var db = null;
var dbs = app.databases();
for (var i = 0; i < dbs.length; i++) { if (dbs[i].name() === dbName) { db = dbs[i]; break; } }
if (!db) throw new Error("Database not open: " + dbName);
var recs = db.contents;
function col(f) { try { var v = f(); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
function iso(a) { return a.map(function (d) { return d && d.toISOString ? d.toISOString() : ""; }); }
var uuid = col(function () { return recs.uuid(); });
JSON.stringify({
  uuid: uuid,
  type: col(function () { return recs.recordType(); }),
  added: iso(col(function () { return recs.additionDate(); })),
  date: iso(col(function () { return recs.creationDate(); })),
  name: col(function () { return recs.name(); }),
  path: col(function () { return recs.path(); })
});`;
}

/** Body text for the given records (only the ones about to be ingested). */
export function mailTextScript(db: string, uuids: string[]): string {
  return `/*OP:mail-text*/ ${JXA_APP}
var dbName = ${jxaLiteral(db)};
var uuids = ${JSON.stringify(uuids)};
var db = null;
var dbs = app.databases();
for (var i = 0; i < dbs.length; i++) { if (dbs[i].name() === dbName) { db = dbs[i]; break; } }
if (!db) throw new Error("Database not open: " + dbName);
JSON.stringify(uuids.map(function (u) {
  var t = "";
  try { var r = app.getRecordWithUuid(u, { in: db.root() }); t = r.plainText() || ""; } catch (e) {}
  return { uuid: u, text: t.slice(0, ${BODY_CAP}) };
}));`;
}

/** Zip property columns into records, keep emails after `cursor`, oldest first (callers reverse for newest-first). A missing column leaves its field empty. */
export function zipIndex(c: IndexColumns, cursor?: Cursor): Omit<RawMail, "text">[] {
  const rows: Omit<RawMail, "text">[] = [];
  const curAdded = cursor?.added ?? "";
  const curUuid = cursor?.uuid ?? "";
  for (let i = 0; i < c.uuid.length; i++) {
    if (c.type && c.type[i] !== undefined && c.type[i] !== "email") continue;
    const uuid = c.uuid[i];
    const added = c.added?.[i] ?? "";
    if (curAdded && (added < curAdded || (added === curAdded && uuid <= curUuid))) continue;
    rows.push({ uuid, added, date: c.date?.[i] ?? "", name: c.name?.[i] ?? "", path: c.path?.[i] || undefined });
  }
  rows.sort((x, y) => (x.added < y.added ? -1 : x.added > y.added ? 1 : x.uuid < y.uuid ? -1 : x.uuid > y.uuid ? 1 : 0));
  return rows;
}

function runJson<T>(executor: JxaExecutor, script: string): T {
  const out = executor.run(script).stdout.trim();
  return JSON.parse(out || "null") as T;
}

export function listOpenDatabases(executor: JxaExecutor): string[] {
  return runJson<string[]>(executor, listOpenDatabasesScript()) ?? [];
}

/** All mail records of one OPEN database after `cursor` (oldest first), without body text. */
export function readMailIndex(executor: JxaExecutor, db: string, cursor?: Cursor): Omit<RawMail, "text">[] {
  const cols = runJson<IndexColumns>(executor, mailIndexScript(db));
  return cols ? zipIndex(cols, cursor) : [];
}

/** Body text (and, for fakes, raw headers) of the given records. */
export function readMailTexts(executor: JxaExecutor, db: string, uuids: string[]): Map<string, { text: string; rawHeaders?: string }> {
  const rows = runJson<{ uuid: string; text: string; rawHeaders?: string }[]>(executor, mailTextScript(db, uuids)) ?? [];
  return new Map(rows.map((r) => [r.uuid, r]));
}

// ---------------------------------------------------------------- parsing

function readHeadFromFile(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf-8");
  } finally {
    closeSync(fd);
  }
}

function headerSection(raw: string): string {
  const crlf = raw.indexOf("\r\n\r\n");
  const lf = raw.indexOf("\n\n");
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return raw.slice(0, crlf);
  if (lf !== -1) return raw.slice(0, lf);
  return raw;
}

const ADDR_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function extractAddresses(s: string | undefined): string[] {
  if (!s) return [];
  const seen = new Set<string>();
  for (const m of s.match(ADDR_RE) ?? []) seen.add(m.toLowerCase());
  return [...seen];
}

function fromName(from: string): string {
  const i = from.indexOf("<");
  const n = (i > 0 ? from.slice(0, i) : "").trim().replace(/^"|"$/g, "").trim();
  return n;
}

export function parseRawMail(raw: RawMail, db: string): ParsedMail {
  let head = raw.rawHeaders;
  if (head === undefined && raw.path) {
    try {
      head = readHeadFromFile(raw.path);
    } catch {
      head = "";
    }
  }
  const h = parseHeaders(headerSection(head ?? ""));
  const get = (n: string): string => {
    const v = h.get(n);
    return v === undefined ? "" : decodeEncodedWords(v.trim());
  };
  const from = get("from");
  const refs = get("references").match(/<[^>]+>/g) ?? [];
  const messageId = get("message-id");
  const inReplyTo = get("in-reply-to").match(/<[^>]+>/)?.[0] ?? "";
  const threadId = refs[0] || inReplyTo || messageId || raw.uuid;
  const subject = get("subject") || raw.name || "";
  const to = extractAddresses(get("to"));
  const cc = extractAddresses(get("cc"));
  const kind = classifyKind({
    from: extractAddresses(from)[0] ?? from,
    to,
    cc,
    listId: get("list-id"),
    precedence: get("precedence"),
    autoSubmitted: get("auto-submitted"),
    listUnsubscribe: get("list-unsubscribe"),
    contentType: get("content-type"),
    subject,
  } as Parameters<typeof classifyKind>[0]);
  const parsedDate = get("date") ? new Date(get("date")) : null;
  const date =
    parsedDate && !isNaN(parsedDate.getTime())
      ? parsedDate.toISOString()
      : raw.date || raw.added;
  const record: MailRecord = {
    id: raw.uuid,
    db,
    dtUuid: raw.uuid,
    date,
    subject,
    fromAddr: extractAddresses(from)[0] ?? "",
    fromName: fromName(from),
    to,
    cc,
    threadId,
    kind,
  };
  return { record, body: raw.text, cursor: { added: raw.added, uuid: raw.uuid } };
}

// ---------------------------------------------------------------- sync

export interface SyncOptions {
  /** timeout of the DEVONthink reachability probe (default 15 s) */
  probeTimeoutMs?: number;
  store: MailStore;
  embedder: Embedder;
  executor: JxaExecutor;
  /** subset of open databases; default all open */
  databases?: string[];
  /** explicit paths of closed archive databases (opened one at a time, closed again) */
  archives?: string[];
  dryRun?: boolean;
  /** max mails to ingest (dry-run: to read) in total */
  limit?: number;
  batchSize?: number;
  /** embed list/bulk/notification/calendar mails too */
  embedLists?: boolean;
  /** embed chunks stored without vectors */
  backfill?: boolean;
  /** ignore the saved checkpoint and walk the whole database (already indexed mails are skipped by id) */
  full?: boolean;
  /** absolute epoch ms after which to stop */
  deadline?: number;
  /** reconcile moved/trashed/duplicate rows after the ingest (default true) */
  reconcile?: boolean;
  /** window of the reconcile for rows of the synced databases (default 30 days; Eingang rows are always checked) */
  reconcileDays?: number;
  log?: (msg: string) => void;
}

export interface DbReport {
  read: number;
  skipped: number;
  indexed: number;
  chunks: number;
  embedded: number;
  missing: number;
  byKind: Record<string, number>;
  error?: string;
  /** mails whose write failed (the rest of the database continued); retried by the next run */
  failed?: { id: string; error: string }[];
  /** records of this database still to do when the run stopped early (estimate) */
  remaining?: number;
}

export interface SyncResult {
  dryRun: boolean;
  databases: Record<string, DbReport>;
  backfilled: number;
  stoppedBy?: "limit" | "deadline";
  /** true when the time budget ran out: checkpoints are saved, the next run continues (a success, not an error) */
  partial?: boolean;
  /** databases not started because the run stopped first */
  notStarted?: string[];
  /** moved / trashed / duplicate rows fixed after the ingest */
  reconcile?: ReconcileReport;
}

function newReport(): DbReport {
  return { read: 0, skipped: 0, indexed: 0, chunks: 0, embedded: 0, missing: 0, byKind: {} };
}

export async function syncMail(opts: SyncOptions): Promise<SyncResult> {
  const { store, embedder, executor } = opts;
  const dryRun = opts.dryRun ?? false;
  const log = opts.log ?? ((): void => {});
  const batchSize = opts.batchSize ?? BATCH_DEFAULT;
  const result: SyncResult = { dryRun, databases: {}, backfilled: 0 };
  let remaining = opts.limit ?? Infinity;
  const stop = (): boolean => {
    if (opts.deadline !== undefined && Date.now() > opts.deadline) {
      result.stoppedBy = "deadline";
      return true;
    }
    if (remaining <= 0) {
      result.stoppedBy = "limit";
      return true;
    }
    return false;
  };

  /** ids handled in this run: the same record can be reached through two databases or twice in one index */
  const done = new Set<string>();

  const ingestDb = async (db: string): Promise<void> => {
    const rep = (result.databases[db] ??= newReport());
    const key = `ingest:${db}`;
    const saved = await store.getState(key);
    const state: Cursor | undefined = saved && !opts.full ? (JSON.parse(saved) as Cursor) : undefined;
    const base: Cursor | undefined = state ? { added: state.added, uuid: state.uuid } : undefined;
    let top = state?.top;
    let floor = state?.floor;
    // newest first: new mail above the checkpoint, then the older backlog; the finished range is skipped
    const index = readMailIndex(executor, db, base)
      .reverse()
      .filter((r) => !(top && floor && cmpPos(r, floor) >= 0 && cmpPos(r, top) <= 0));
    const save = async (finished: boolean): Promise<void> => {
      if (dryRun || !top) return;
      const next: Cursor = finished ? { added: top.added, uuid: top.uuid } : { ...(base ?? { added: "", uuid: "" }), top, floor };
      await store.setState(key, JSON.stringify(next));
    };
    let pos = 0;
    while (pos < index.length && !stop()) {
      const want = remaining === Infinity ? batchSize : Math.min(batchSize, Math.max(remaining, 1));
      const slice = index.slice(pos, pos + want);
      pos += slice.length;
      const missing = new Set(await store.missingIds(slice.map((r) => r.uuid)));
      const need = slice.filter((r) => missing.has(r.uuid)).map((r) => r.uuid);
      const texts = need.length ? readMailTexts(executor, db, need) : new Map();
      for (const meta of slice) {
        rep.read++;
        if (!missing.has(meta.uuid)) {
          rep.skipped++;
          continue;
        }
        if (remaining <= 0) break;
        if (done.has(meta.uuid)) {
          rep.skipped++;
          continue;
        }
        done.add(meta.uuid);
        const raw: RawMail = { ...meta, text: texts.get(meta.uuid)?.text ?? "", rawHeaders: texts.get(meta.uuid)?.rawHeaders };
        const parsed = parseRawMail(raw, db);
        const kind = parsed.record.kind;
        rep.byKind[kind] = (rep.byKind[kind] ?? 0) + 1;
        remaining--;
        rep.indexed++;
        if (dryRun) {
          const t = chunkFor(parsed, kind, opts.embedLists ?? false);
          rep.chunks += t.length;
          continue;
        }
        try {
          const ct = chunkFor(parsed, kind, opts.embedLists ?? false);
          const chunks: MailChunkInput[] = ct.map((text, seq) => ({
            mailId: parsed.record.id,
            seq,
            text,
            source: "body",
            vec: null,
            model: "",
          }));
          await embedInto(embedder, chunks, rep, log);
          // chunks first: a mail row without chunks would be skipped as "already indexed" on the next run
          await store.replaceChunks(parsed.record.id, chunks);
          await store.upsertMail(parsed.record);
          rep.chunks += chunks.length;
        } catch (e) {
          rep.indexed--;
          rep.byKind[kind]--;
          (rep.failed ??= []).push({ id: parsed.record.id, error: errMsg(e) });
          log(`${db}: mail ${parsed.record.id} failed: ${errMsg(e)}`);
        }
      }
      const first: Pos = { added: slice[0].added, uuid: slice[0].uuid };
      const last: Pos = { added: slice[slice.length - 1].added, uuid: slice[slice.length - 1].uuid };
      if (!top || !floor) {
        top = first;
        floor = last;
      } else {
        if (cmpPos(first, top) > 0) top = first;
        if (cmpPos(last, floor) < 0) floor = last;
      }
      await save(false);
      log(`${db}: ${rep.read} read, ${rep.indexed} new`);
    }
    if (pos >= index.length) await save(true);
    else rep.remaining = index.length - pos;
  };

  const unreachable = probeDevonthink(executor, opts.probeTimeoutMs);
  if (unreachable) {
    for (const n of [...(opts.databases ?? []), ...(opts.archives ?? [])].concat(opts.databases?.length || opts.archives?.length ? [] : ["DEVONthink"])) {
      (result.databases[n] ??= newReport()).error = unreachable;
    }
    log(unreachable);
    if (opts.backfill && !dryRun) result.backfilled = await backfillVectors(store, embedder, opts.limit, opts.deadline, log);
    return result;
  }

  const scopes: { name: string; close?: boolean }[] = [];
  const open = opts.databases ?? listOpenDatabases(executor);
  // databases without a backlog walk in progress first (inbox: new mail only), newest ingested first, never-synced last;
  // databases still mid-backlog go after them so a huge archive cannot eat the whole budget and starve the inbox
  const newest = new Map<string, string>();
  const midBacklog = new Map<string, boolean>();
  for (const name of open) {
    const raw = opts.full ? undefined : await store.getState(`ingest:${name}`);
    const c = raw ? (JSON.parse(raw) as Cursor) : undefined;
    newest.set(name, c ? (c.top?.added ?? c.added) : "");
    midBacklog.set(name, !!(c?.top && c?.floor));
  }
  const ordered = [...open].sort((x, y) => {
    if (midBacklog.get(x) !== midBacklog.get(y)) return midBacklog.get(x) ? 1 : -1;
    return newest.get(x)! < newest.get(y)! ? 1 : newest.get(x)! > newest.get(y)! ? -1 : 0;
  });
  for (const name of ordered) scopes.push({ name });

  for (const s of scopes) {
    if (stop()) {
      (result.notStarted ??= []).push(s.name);
      continue;
    }
    try {
      await ingestDb(s.name);
    } catch (e) {
      (result.databases[s.name] ??= newReport()).error = errMsg(e);
      log(`${s.name}: ${errMsg(e)}`);
    }
  }

  for (const path of opts.archives ?? []) {
    if (stop()) break;
    let name = "";
    let opened = false;
    try {
      const info = runJson<{ name: string; wasOpen: boolean }>(executor, openArchiveScript(path));
      name = info.name;
      opened = !info.wasOpen;
      await ingestDb(name);
    } catch (e) {
      (result.databases[name || path] ??= newReport()).error = errMsg(e);
      log(`${name || path}: ${errMsg(e)}`);
    } finally {
      if (opened && name) {
        try {
          executor.run(closeDatabaseScript(name));
        } catch (e) {
          log(`close ${name} failed: ${errMsg(e)}`);
        }
      }
    }
  }

  const synced = scopes.map((s) => s.name).filter((n) => !result.notStarted?.includes(n) && !result.databases[n]?.error);
  if ((opts.reconcile ?? true) && synced.length) {
    try {
      result.reconcile = await reconcileIndex(store, executor, { execute: !dryRun, dbs: synced, alwaysDbs: [INBOX_DB], days: opts.reconcileDays ?? RECONCILE_DAYS, deadline: opts.deadline, log });
    } catch (e) {
      log(`reconcile failed: ${errMsg(e)}`);
    }
  }
  if (opts.backfill && !dryRun) result.backfilled = await backfillVectors(store, embedder, opts.limit, opts.deadline, log);
  if (result.stoppedBy === "deadline") result.partial = true;
  return result;
}

function chunkFor(p: ParsedMail, kind: MailKind, embedLists: boolean): string[] {
  if (!embedLists && NO_CHUNK_KINDS.includes(kind)) return [];
  const clean = cleanBody(p.body);
  return chunkText(clean);
}

async function embedInto(
  embedder: Embedder,
  chunks: MailChunkInput[],
  rep: DbReport,
  log: (m: string) => void,
): Promise<void> {
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    const slice = chunks.slice(i, i + EMBED_BATCH);
    try {
      const vecs = await embedder.embed(slice.map((c) => c.text));
      slice.forEach((c, j) => {
        c.vec = vecs[j];
        c.model = embedder.model;
      });
      rep.embedded += slice.length;
    } catch (e) {
      rep.missing += slice.length;
      log(`embedder failed: ${errMsg(e)}`);
    }
  }
}

/** Embed chunks stored without vectors. Stops on first embedder failure. */
export async function backfillVectors(
  store: MailStore,
  embedder: Embedder,
  limit: number | undefined,
  deadline: number | undefined,
  log: (m: string) => void = () => {},
): Promise<number> {
  let done = 0;
  while (limit === undefined || done < limit) {
    if (deadline !== undefined && Date.now() > deadline) break;
    const todo = await store.chunksToEmbed(EMBED_BATCH, embedder.model);
    if (todo.length === 0) break;
    try {
      const vecs = await embedder.embed(todo.map((t) => t.text));
      for (let i = 0; i < todo.length; i++) {
        await store.setVector(todo[i].mailId, todo[i].seq, vecs[i], embedder.model);
      }
      done += todo.length;
    } catch (e) {
      log(`backfill stopped: ${errMsg(e)}`);
      break;
    }
  }
  return done;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
