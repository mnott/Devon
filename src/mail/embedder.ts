/** mail/embedder.ts — Ollama embedder (POST {url}/api/embed). */
import type { Embedder } from "./types.js";

export const ARCTIC_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
const BATCH = 16;

export class OllamaEmbedder implements Embedder {
  readonly model: string;
  readonly dim: number;
  private readonly url: string;
  private readonly timeoutMs: number;

  constructor(cfg: { url: string; model: string; dim: number }, timeoutMs = 120_000) {
    this.url = cfg.url.replace(/\/+$/, "");
    this.model = cfg.model;
    this.dim = cfg.dim;
    this.timeoutMs = timeoutMs;
  }

  async embed(texts: string[], opts?: { query?: boolean }): Promise<Float32Array[]> {
    const prefix = opts?.query && /arctic/i.test(this.model) ? ARCTIC_QUERY_PREFIX : "";
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const input = texts.slice(i, i + BATCH).map((t) => prefix + t);
      out.push(...(await this.post(input)));
    }
    return out;
  }

  private async post(input: string[]): Promise<Float32Array[]> {
    let res: Response;
    try {
      res = await fetch(`${this.url}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, input }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const why = (e as Error).name === "TimeoutError" ? `timed out after ${this.timeoutMs} ms` : String((e as Error).message ?? e);
      throw new Error(`embedder unreachable at ${this.url} (${why}); is ollama running and model "${this.model}" pulled?`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`embedder ${this.url} returned HTTP ${res.status}: ${body}`);
    }
    const j = (await res.json()) as { embeddings?: number[][] };
    if (!j.embeddings || j.embeddings.length !== input.length) throw new Error(`embedder returned ${j.embeddings?.length ?? 0} vectors for ${input.length} inputs`);
    return j.embeddings.map((e) => Float32Array.from(e));
  }
}
