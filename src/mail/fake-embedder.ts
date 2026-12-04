/** Deterministic hash bag-of-words embedder for tests (no model, no network). */
import { createHash } from "node:crypto";
import type { Embedder } from "./types.js";

export class FakeEmbedder implements Embedder {
  readonly model: string;
  constructor(readonly dim = 64, model = "fake-bow") {
    this.model = model;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.one(t));
  }

  private one(text: string): Float32Array {
    const v = new Float32Array(this.dim);
    for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      const h = createHash("md5").update(w).digest();
      v[h.readUInt32LE(0) % this.dim] += 1;
    }
    let n = 0;
    for (const x of v) n += x * x;
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= n;
    return v;
  }
}
