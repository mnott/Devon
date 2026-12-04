/** mail/search.ts — query-level API over a MailStore + Embedder. */
import type { Embedder, MailFilter, MailHit, MailStatus, MailStore, Ranking } from "./types.js";

export interface SearchOptions extends MailFilter {
  query: string;
  limit?: number;
  ranking?: Ranking;
}

export interface SearchResult {
  hits: MailHit[];
  /** set when the embedder failed and only keyword search ran */
  degraded?: string;
}

export async function searchMail(store: MailStore, embedder: Embedder, opts: SearchOptions): Promise<SearchResult> {
  const { query, limit = 10, ranking, ...filter } = opts;
  let qvec: Float32Array | null = null;
  let degraded: string | undefined;
  try {
    qvec = (await embedder.embed([query], { query: true }))[0] ?? null;
  } catch (e) {
    degraded = `keyword-only: ${(e as Error).message}`;
  }
  const hits = await store.search(query, qvec, filter, limit, { ranking });
  return degraded ? { hits, degraded } : { hits };
}

export async function mailStatus(store: MailStore, embedder: Pick<Embedder, "model">): Promise<MailStatus> {
  return store.status(embedder.model);
}
