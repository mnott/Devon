import type { Embedder } from "./types.js";
export class FakeEmbedder implements Embedder {
  readonly model = "fake"; readonly dim: number;
  constructor(dim = 8) { this.dim = dim; }
  async embed(texts: string[]): Promise<Float32Array[]> { return texts.map(() => new Float32Array(this.dim).fill(1)); }
}
