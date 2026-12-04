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

export interface Cursor {
  /** ISO added date of the last ingested record */
  added: string;
  uuid: string;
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

export function mailBatchScript(db: string, cursor: Cursor | undefined, size: number): string {
  return `/*OP:mail-batch*/ ${JXA_APP}
var dbName = ${jxaLiteral(db)};
var curAdded = ${jxaLiteral(cursor?.added ?? "")};
var curUuid = ${jxaLiteral(cursor?.uuid ?? "")};
var size = ${size};
var db = null;
var dbs = app.databases();
for (var i = 0; i < dbs.length; i++) { if (dbs[i].name() === dbName) { db = dbs[i]; break; } }
if (!db) throw new Error("Database not open: " + dbName);
var recs = app.search("kind:email", { in: db.root() });
var rows = [];
for (var j = 0; j < recs.length; j++) {
  var r = recs[j];
  var a = r.additionDate();
  var iso = a ? a.toISOString() : "";
  var u = r.uuid();
  if (curAdded && (iso < curAdded || (iso === curAdded && u <= curUuid))) continue;
  rows.push({ r: r, iso: iso, u: u });
}
rows.sort(function (x, y) { return x.iso < y.iso ? -1 : x.iso > y.iso ? 1 : (x.u < y.u ? -1 : x.u > y.u ? 1 : 0); });
rows = rows.slice(0, size);
JSON.stringify(rows.map(function (x) {
  var r = x.r;
  var t = "";
  try { t = r.plainText() || ""; } catch (e) {}
  var d = null; try { d = r.creationDate(); } catch (e) {}
  var p = null; try { p = r.path(); } catch (e) {}
  return { uuid: x.u, added: x.iso, date: d ? d.toISOString() : "", name: r.name(), path: p, text: t.slice(0, ${BODY_CAP}) };
}));`;
}

function runJson<T>(executor: JxaExecutor, script: string): T {
  const out = executor.run(script).stdout.trim();
  return JSON.parse(out || "null") as T;
}

export function listOpenDatabases(executor: JxaExecutor): string[] {
  return runJson<string[]>(executor, listOpenDatabasesScript()) ?? [];
}

/** Read the next batch of mail records after `cursor` from one OPEN database. */
export function readMailBatch(
  executor: JxaExecutor,
  db: string,
  cursor?: Cursor,
  size: number = BATCH_DEFAULT,
): RawMail[] {
  return runJson<RawMail[]>(executor, mailBatchScript(db, cursor, size)) ?? [];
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
  /** absolute epoch ms after which to stop */
  deadline?: number;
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
}

export interface SyncResult {
  dryRun: boolean;
  databases: Record<string, DbReport>;
  backfilled: number;
  stoppedBy?: "limit" | "deadline";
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

  const ingestDb = async (db: string): Promise<void> => {
    const rep = (result.databases[db] ??= newReport());
    const key = `ingest:${db}`;
    const saved = await store.getState(key);
    let cursor: Cursor | undefined = saved ? (JSON.parse(saved) as Cursor) : undefined;
    while (!stop()) {
      const want = remaining === Infinity ? batchSize : Math.min(batchSize, Math.max(remaining, 1));
      const raws = readMailBatch(executor, db, cursor, want);
      if (raws.length === 0) break;
      const missing = new Set(await store.missingIds(raws.map((r) => r.uuid)));
      for (const raw of raws) {
        rep.read++;
        if (!missing.has(raw.uuid)) {
          rep.skipped++;
          continue;
        }
        if (remaining <= 0) break;
        const parsed = parseRawMail(raw, db);
        const kind = parsed.record.kind;
        rep.byKind[kind] = (rep.byKind[kind] ?? 0) + 1;
        remaining--;
        rep.indexed++;
        if (dryRun) {
          const texts = chunkFor(parsed, kind, opts.embedLists ?? false);
          rep.chunks += texts.length;
          continue;
        }
        await store.upsertMail(parsed.record);
        const texts = chunkFor(parsed, kind, opts.embedLists ?? false);
        const chunks: MailChunkInput[] = texts.map((text, seq) => ({
          mailId: parsed.record.id,
          seq,
          text,
          source: "body",
          vec: null,
          model: "",
        }));
        await embedInto(embedder, chunks, rep, log);
        await store.replaceChunks(parsed.record.id, chunks);
        rep.chunks += chunks.length;
      }
      cursor = {
        added: raws[raws.length - 1].added,
        uuid: raws[raws.length - 1].uuid,
      };
      if (!dryRun) await store.setState(key, JSON.stringify(cursor));
      log(`${db}: ${rep.read} read, ${rep.indexed} new`);
      if (raws.length < want) break;
    }
  };

  const scopes: { name: string; close?: boolean }[] = [];
  const open = opts.databases ?? listOpenDatabases(executor);
  for (const name of open) scopes.push({ name });

  for (const s of scopes) {
    if (stop()) break;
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

  if (opts.backfill && !dryRun) result.backfilled = await backfillVectors(store, embedder, opts.limit, opts.deadline, log);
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
