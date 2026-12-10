/**
 * mail/repair-db.ts — `devon mail-repair-db [--execute]`: rows whose db is a rolodex hex shard
 * ("3f") get the DEVONthink database name from dt_database. Idempotent; dry-run by default.
 */
import type { DbRepairReport, MailStore } from "./types.js";

export function formatRepair(r: DbRepairReport): string[] {
  const by = Object.entries(r.byDb).map(([k, n]) => `${k}=${n}`).join(", ") || "-";
  return [
    `rows with hex-shard db: ${r.badRows}`,
    `${r.executed ? "fixed" : "would fix"} from dt_database: ${r.fixable} (${by})`,
    `unresolved (empty dt_database, left as is): ${r.unresolved}`,
    ...(r.executed ? [] : ["DRY-RUN: nothing written; re-run with --execute."]),
  ];
}

export async function runRepairDbCli(argv: string[], open: () => Promise<MailStore>, out: (l: string) => void = (l) => process.stdout.write(l + "\n")): Promise<number> {
  const store = await open();
  try {
    for (const l of formatRepair(await store.repairDbNames(argv.includes("--execute")))) out(l);
    return 0;
  } finally { await store.close(); }
}
