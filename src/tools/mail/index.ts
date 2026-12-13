/**
 * tools/mail — MCP tools over Devon's mail index (hybrid semantic + keyword
 * search over mail ingested from DEVONthink). Store and embedder are opened
 * lazily and can be injected for tests.
 */

import { z } from "zod";
import { defineTool } from "../../jxa/types.js";
import type { McpTool } from "../../jxa/types.js";
import { OsascriptExecutor, type JxaExecutor } from "../../jxa/executor.js";
import type { Embedder, MailStore } from "../../mail/types.js";
import { loadMailConfig, openStore } from "../../mail/config.js";
import { OllamaEmbedder } from "../../mail/embedder.js";
import { searchMail, mailStatus } from "../../mail/search.js";
import { syncMail } from "../../mail/ingest.js";
import { resolveDtLinks } from "../../mail/resolve-dt.js";
import { reclassifyKinds } from "../../mail/reclassify.js";

/** osascript timeout for mail_sync scripts: 30 min covers a bulk read of a ~150k record database. */
export const DEFAULT_SYNC_TIMEOUT_MS = 30 * 60_000;

/** default mail_sync time budget: stays inside a 120 min caller limit */
export const DEFAULT_BUDGET_MIN = 100;

export function syncTimeoutMs(arg?: number): number {
  const env = Number(process.env.DEVON_MAIL_TIMEOUT_MS);
  return arg ?? (Number.isFinite(env) && env > 0 ? env : DEFAULT_SYNC_TIMEOUT_MS);
}

export interface MailToolDeps {
  store?: MailStore;
  embedder?: Embedder;
  executor?: JxaExecutor;
}

const CAVEAT =
  "Searches the Devon mail index (mail ingested from DEVONthink), not DEVONthink itself. " +
  "An empty result is not proof of absence: check coverage with mail_status (kinds, date range, missing embeddings, databases).";

export function createMailTools(deps: MailToolDeps = {}): McpTool[] {
  let store = deps.store;
  let embedder = deps.embedder;
  const getStore = async (): Promise<MailStore> => (store ??= await openStore());
  const getEmbedder = (): Embedder =>
    (embedder ??= new OllamaEmbedder(loadMailConfig().embedder));
  const guard = async (fn: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await fn();
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };

  const search = defineTool({
    name: "mail_search",
    description: `Semantic + keyword search over mail. ${CAVEAT} Hits carry x-devonthink-item links.`,
    schema: z.object({
      query: z.string().min(1).describe("What to look for"),
      person: z.string().optional().describe("Name or address fragment of sender/recipient"),
      company: z.string().optional().describe("Address domain, e.g. acme.com"),
      since: z.string().optional().describe("ISO date YYYY-MM-DD, inclusive"),
      addresses: z.array(z.string()).optional().describe("Exact addresses (any of from/to/cc)"),
      limit: z.number().int().positive().max(100).optional(),
    }),
    run: (args) =>
      guard(async () => {
        const r = await searchMail(await getStore(), getEmbedder(), args);
        return { count: r.hits.length, hits: r.hits, ...(r.degraded ? { degraded: r.degraded } : {}) };
      }),
  });

  const status = defineTool({
    name: "mail_status",
    description:
      "Coverage of the Devon mail index: mails and chunks, kinds, embedded vs missing vectors, " +
      "oldest/newest, embedding models and mismatch with the configured one, backend and location. " +
      "Read this before concluding from an empty mail_search.",
    schema: z.object({}),
    run: () => guard(async () => mailStatus(await getStore(), getEmbedder())),
  });

  const sync = defineTool({
    name: "mail_sync",
    description:
      "Ingest mail from DEVONthink into the Devon mail index (incremental, newest mail first, then older backlog; resumable per-database checkpoints; stops at budgetMin and reports partial). " +
      "Reads currently OPEN databases only; closed archive databases are opened (one at a time, then closed again) " +
      "only when listed in `archives`. dryRun defaults to true and only counts per database and kind. " +
      "backfill embeds chunks stored without vectors. " + CAVEAT,
    schema: z.object({
      databases: z.array(z.string()).optional().describe("Open database names (default: all open)"),
      archives: z.array(z.string()).optional().describe("Paths of closed .dtBase2 archives to open, ingest and close"),
      limit: z.number().int().positive().optional().describe("Max mails to ingest"),
      backfill: z.boolean().optional().describe("Embed chunks that have no vector yet"),
      embedLists: z.boolean().optional().describe("Also chunk/embed list, bulk, notification, calendar mails"),
      dryRun: z.boolean().optional().describe("Default true: count only, no writes, no embedding"),
      full: z.boolean().optional().describe("Ignore the per-database checkpoint and walk everything (default: only records added since the checkpoint)"),
      budgetMin: z.number().positive().optional().describe("Time budget in minutes (default 100): when spent, stops after the current batch, saves checkpoints and returns partial:true with remaining per database; the next run continues"),
      timeoutMs: z.number().int().positive().optional().describe(`Per-script osascript timeout in ms (default env DEVON_MAIL_TIMEOUT_MS or ${DEFAULT_SYNC_TIMEOUT_MS})`),
    }),
    run: (args) =>
      guard(() =>
        getStore().then(async (s) =>
          syncMail({
            store: s,
            embedder: getEmbedder(),
            executor: deps.executor ?? new OsascriptExecutor({ timeout: syncTimeoutMs(args.timeoutMs) }),
            full: args.full,
            databases: args.databases,
            archives: args.archives,
            limit: args.limit,
            backfill: args.backfill,
            embedLists: args.embedLists,
            dryRun: args.dryRun ?? true,
            deadline: Date.now() + (args.budgetMin ?? DEFAULT_BUDGET_MIN) * 60_000,
          }),
        ),
      ),
  });

  const byAddress = defineTool({
    name: "mail_by_address",
    description:
      "Mail header rows (newest first) where an address is sender, recipient or cc, with x-devonthink-item links. " +
      "Headers only, no semantic ranking. " + CAVEAT,
    schema: z.object({
      address: z.string().min(1),
      since: z.string().optional().describe("ISO date YYYY-MM-DD, inclusive"),
      limit: z.number().int().positive().max(500).optional(),
    }),
    run: (args) =>
      guard(async () => {
        const rows = await (await getStore()).byAddress(args.address.toLowerCase(), {
          since: args.since,
          limit: args.limit ?? 50,
        });
        return {
          count: rows.length,
          mails: rows.map((m) => ({ ...m, link: `x-devonthink-item://${m.dtUuid}` })),
        };
      }),
  });

  const reclassify = defineTool({
    name: "mail_reclassify",
    description:
      "Reclassify \"person\" mail rows as notification/bulk using automated-sender signals (system local part, automated tokens, marketing subdomains). " +
      "dryRun defaults to true (counts only, no writes). Reports per-kind before/after counts and the top 20 senders. " +
      "Never demotes senders the index has mailed to (ownerWroteTo). " + CAVEAT,
    schema: z.object({
      dryRun: z.boolean().optional().describe("Default true: count only, no writes"),
    }),
    run: (args) =>
      guard(async () => reclassifyKinds(await getStore(), { dryRun: args.dryRun !== false })),
  });

  const repairDb = defineTool({
    name: "mail_repair_db",
    description:
      "Repair mail rows whose db is a rolodex hex shard (e.g. \"3f\") by taking the DEVONthink database name from dt_database. " +
      "dryRun defaults to true (counts only, no writes). Idempotent. " + CAVEAT,
    schema: z.object({ dryRun: z.boolean().optional().describe("Default true: count only, no writes") }),
    run: (args) => guard(async () => (await getStore()).repairDbNames(args.dryRun === false)),
  });

  const resolveDt = defineTool({
    name: "mail_resolve_dt",
    description:
      "Link mail rows without a DEVONthink record (empty dt_uuid) to their record in the open databases: by uuid (also bracketed), Message-ID in the record URL, " +
      "then normalised subject within +-7 days. On a hit sets db, dt_uuid, dt_database, dt_path, dt_location. dryRun defaults to true (counts only). " + CAVEAT,
    schema: z.object({
      dryRun: z.boolean().optional().describe("Default true: count only, no writes"),
      databases: z.array(z.string()).optional().describe("Open database names to search (default: all open)"),
    }),
    run: (args) =>
      guard(async () =>
        resolveDtLinks(await getStore(), deps.executor ?? new OsascriptExecutor({ timeout: DEFAULT_SYNC_TIMEOUT_MS }), { execute: args.dryRun === false, databases: args.databases }),
      ),
  });

  return [search, status, sync, byAddress, reclassify, repairDb, resolveDt];
}

export const mailTools: McpTool[] = createMailTools();
