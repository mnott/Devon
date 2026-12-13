/**
 * mail/types.ts — contracts of Devon's mail index (storage, embedder, search).
 * Two backends implement MailStore: SQLite (default) and Postgres + pgvector.
 */

/** Header-derivable kinds (same values as rolodex). "person" = real human conversation. */
export type MailKind = "person" | "broadcast" | "list" | "bulk" | "notification" | "calendar";

export interface MailRecord {
  /** stable id: DEVONthink UUID of the mail record (rolodex mail.id) */
  id: string;
  /** DEVONthink database name the record lives in */
  db: string;
  /** DEVONthink UUID, for x-devonthink-item links */
  dtUuid: string;
  /** ISO date of the mail */
  date: string;
  subject: string;
  fromAddr: string;
  fromName: string;
  to: string[];
  cc: string[];
  threadId: string;
  kind: MailKind;
}

export interface MailChunkInput {
  mailId: string;
  /** chunk order; attachment chunks use 1000*(attachmentSeq+1)+i (as rolodex) */
  seq: number;
  text: string;
  /** body | attachment:<seq> */
  source: string;
  /** embedding vector, null when not yet embedded */
  vec: Float32Array | null;
  /** embedder model id that produced vec ("" when vec is null) */
  model: string;
}

export interface MailFilter {
  /** match from/to/cc address or from name (case-insensitive substring) */
  person?: string;
  /** exact addresses (any of from/to/cc) — rolodex passes the addresses of a contact */
  addresses?: string[];
  /** company/domain: address domain suffix, e.g. "acme.com" */
  company?: string;
  /** ISO date YYYY-MM-DD, inclusive lower bound */
  since?: string;
  kinds?: MailKind[];
}

export interface MailHit {
  mailId: string;
  dtUuid: string;
  /** x-devonthink-item://<UUID> */
  link: string;
  date: string;
  subject: string;
  fromAddr: string;
  fromName: string;
  /** recipients as "Name <addr>, ..." */
  to: string;
  db: string;
  kind: MailKind;
  snippet: string;
  /** rolodex ranking: cosine + 0.1 x keyword share + boost; rrf ranking: fused score. Higher = better */
  score: number;
  /** set when the best chunk comes from an attachment */
  attachment?: { seq: number; filename: string };
}

/** "rolodex" (default): cosine + 0.1 x keyword share + subject/sender boost, best chunk per mail. "rrf": reciprocal-rank fusion of vector and keyword lists. */
export type Ranking = "rolodex" | "rrf";
export interface SearchOpts { ranking?: Ranking }

export interface MailStatus {
  backend: "sqlite" | "postgres";
  location: string;
  mails: number;
  chunks: number;
  embeddedChunks: number;
  missingChunks: number;
  mailsWithoutChunks: number;
  byKind: Record<string, number>;
  /** embedding models found in the index with their vector counts */
  models: Record<string, number>;
  /** model currently configured; mismatch with `models` means stale vectors */
  configuredModel: string;
  modelMismatch: boolean;
  /** min/max over plausible dates only (non-empty, not after now + 1 day) */
  oldest: string;
  newest: string;
  /** rows with an empty or future date, excluded from oldest/newest */
  implausibleDates: number;
  byDb: Record<string, number>;
}

export interface DbRepairReport {
  executed: boolean;
  /** rows whose db is a hex shard */
  badRows: number;
  /** of those, rows with a usable dt_database */
  fixable: number;
  /** badRows - fixable: left untouched */
  unresolved: number;
  /** rows changed (execute) or that would change (dry-run), per resulting database name */
  byDb: Record<string, number>;
}

/** DEVONthink link found for an index row (mail-resolve-dt). */
export interface DtLink {
  id: string;
  db: string;
  dtUuid: string;
  dtDatabase: string;
  dtPath: string;
  dtLocation: string;
  at: string;
}

/** Index row as seen by reconcile (location data only). */
export interface ReconRow {
  id: string;
  db: string;
  dtUuid: string;
  dtDatabase: string;
  dtLocation: string;
  dtPath: string;
}

/** Which rows reconcile looks at: dt_uuid set AND ((db in dbs AND (added or meta date >= since)) OR db in alwaysDbs). No dbs = all rows. */
export interface ReconScope {
  dbs?: string[];
  alwaysDbs?: string[];
  since?: string;
}

export interface MailStore {
  readonly backend: "sqlite" | "postgres";
  location(): string;
  /** create tables/indexes when missing (idempotent) */
  init(): Promise<void>;
  /** insert or replace a mail header row; keeps chunks */
  upsertMail(m: MailRecord): Promise<void>;
  /** replace all chunks of a mail with the given ones, atomically */
  replaceChunks(mailId: string, chunks: MailChunkInput[]): Promise<void>;
  hasMail(id: string): Promise<boolean>;
  /** ids from `ids` that are NOT yet in the index (resume support) */
  missingIds(ids: string[]): Promise<string[]>;
  /** chunks without vector (or with a vector of another model when model given), for (re-)embedding */
  chunksToEmbed(limit: number, model?: string): Promise<{ mailId: string; seq: number; text: string }[]>;
  setVector(mailId: string, seq: number, vec: Float32Array, model: string): Promise<void>;
  /** hybrid retrieval: cosine over vectors + keyword (FTS5 / GIN tsvector), fused with reciprocal-rank fusion */
  search(query: string, qvec: Float32Array | null, filter: MailFilter, limit: number, opts?: SearchOpts): Promise<MailHit[]>;
  /** header rows by address (from/to/cc), newest first */
  byAddress(address: string, opts: { since?: string; limit?: number }): Promise<MailRecord[]>;
  status(configuredModel: string): Promise<MailStatus>;
  /** key/value state, e.g. ingest checkpoints per database */
  getState(key: string): Promise<string | undefined>;
  setState(key: string, value: string): Promise<void>;
  /** mails + chunks for export/migration, keyset-paged by mail id */
  exportPage(afterId: string, limit: number): Promise<{ mails: MailRecord[]; chunks: MailChunkInput[] }>;
  /** import a page produced by exportPage (vectors kept as is) */
  importPage(page: { mails: MailRecord[]; chunks: MailChunkInput[] }): Promise<void>;
  /** header rows only (no chunks), keyset-paged by mail id; for kind reclassification */
  headerPage(afterId: string, limit: number): Promise<MailRecord[]>;
  /** update the kind of existing mails */
  setKinds(updates: { id: string; kind: MailKind }[]): Promise<void>;
  /** set db from dt_database for rows whose db is a hex shard; dry-run unless execute */
  repairDbNames(execute: boolean): Promise<DbRepairReport>;
  /** rows with empty dt_uuid, keyset-paged by id */
  unlinkedPage(afterId: string, limit: number): Promise<MailRecord[]>;
  /** set db, dt_uuid, dt_database, dt_path, dt_location, dt_meta_at on existing rows */
  setDtLinks(links: DtLink[]): Promise<void>;
  /** rows with dt_uuid set in the scope, keyset-paged by id (mail reconcile) */
  reconcilePage(afterId: string, limit: number, scope: ReconScope): Promise<ReconRow[]>;
  /** location rows for the given ids */
  rowsByIds(ids: string[]): Promise<ReconRow[]>;
  /** delete mails with their chunks, body and search rows */
  deleteMails(ids: string[]): Promise<void>;
  close(): Promise<void>;
}

export interface Embedder {
  /** model id recorded per vector */
  readonly model: string;
  readonly dim: number;
  /** `query` true adds the model's query prefix (arctic-embed: "Represent this sentence for searching relevant passages: ") */
  embed(texts: string[], opts?: { query?: boolean }): Promise<Float32Array[]>;
}

/** Persistent config (~/.devon/config.json, mode 0600) */
export interface MailIndexConfig {
  backend: "sqlite" | "postgres";
  /** sqlite file; default ~/.devon/mail-index.db */
  sqliteFile?: string;
  /** postgres URL (contains the password: file is 0600) */
  postgresUrl?: string;
  /** postgres schema, default "devon" */
  postgresSchema?: string;
  /** docker container created by setup, if any */
  dockerContainer?: string;
  embedder: { url: string; model: string; dim: number };
}
