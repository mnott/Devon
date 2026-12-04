/**
 * Parity check: the same queries through rolodex searchMail and Devon's Postgres search, top-5 overlap per query.
 * Read-only against the live database (schema rolodex vs schema devon, an exact copy).
 * Run with bun: ROLODEX_DIR=~/dev/ai/rolodex bun tools/compare-rolodex.ts [--ranking rrf] [--top 5]
 * Env: DEVON_PG_URL (default: postgresUrl from ~/.devon/config.json), OLLAMA_URL (default http://127.0.0.1:11434).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PgMailStore } from "../src/mail/pg-store.ts";
import { OllamaEmbedder } from "../src/mail/embedder.ts";
import { searchMail as devonSearch } from "../src/mail/search.ts";

export const QUERIES = [
  "invoice", "Bewerbung", "Kündigung", "Capgemini", "LinkedIn connection", "panel preparation", "VPN installation", "Datenbankfehler",
  "Rechnung", "meeting agenda", "contract renewal", "Gehaltsabrechnung", "flight booking confirmation", "password reset", "project status update",
  "Steuererklärung", "job offer", "interview invitation", "Versicherung Police", "quarterly budget review",
];

const arg = (n: string, d: string): string => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const top = Number(arg("top", "5"));
const ranking = arg("ranking", "rolodex") as "rolodex" | "rrf";
const rolodex = (process.env.ROLODEX_DIR ?? join(homedir(), "dev/ai/rolodex")).replace(/^~/, homedir());
const cfg = JSON.parse(readFileSync(join(homedir(), ".devon/config.json"), "utf8")).mailIndex;
const url = process.env.DEVON_PG_URL ?? cfg.postgresUrl;
const emb = new OllamaEmbedder({ url: process.env.OLLAMA_URL ?? cfg.embedder.url, model: cfg.embedder.model, dim: cfg.embedder.dim });

const { openDb } = await import(join(rolodex, "src/db/index.ts"));
const { searchMail: rolodexSearch } = await import(join(rolodex, "src/core/mailsearch.ts"));
const h = await openDb({ backend: "postgres", connectionString: url, schema: "rolodex" });
const store = new PgMailStore({ backend: "postgres", postgresUrl: url, postgresSchema: process.env.DEVON_SCHEMA ?? "devon", embedder: cfg.embedder });
// rolodex adds the arctic query prefix itself
const rEmb = { model: cfg.embedder.model, embed: async (t: string[]) => (await emb.embed(t)).map((v) => Array.from(v)) };

let sum = 0;
console.log(`ranking=${ranking} top=${top}\n#  overlap  query`);
for (const [i, q] of QUERIES.entries()) {
  const r = (await rolodexSearch(h.db, rEmb, { query: q, limit: top })) as { mail_id: string }[];
  const d = (await devonSearch(store, emb, { query: q, limit: top, ranking })).hits;
  const rs = new Set(r.map((x) => x.mail_id));
  const n = d.filter((x) => rs.has(x.mailId)).length;
  sum += n;
  console.log(`${String(i + 1).padStart(2)} ${n}/${top}      ${q}`);
}
console.log(`\ntotal ${sum}/${QUERIES.length * top}`);
await h.close();
await store.close();
