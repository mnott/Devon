import type { Embedder } from "./types.js";
export class OllamaEmbedder implements Embedder {
  readonly model: string; readonly dim: number;
  constructor(c: { url: string; model: string; dim: number }) { this.model = c.model; this.dim = c.dim; }
  async embed(_t: string[]): Promise<Float32Array[]> { throw new Error("stub"); }
}
