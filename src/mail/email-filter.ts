/**
 * email-filter.ts — shared email-record predicate for DEVONthink records.
 *
 * A record counts as an email when recordType is "email", OR kind() contains "Email"
 * (case-insensitive), OR the url starts with "mailto:" / "message:". "unknown" records
 * that pass the test are kept.
 */

/** TS-side predicate. `type`/`kind`/`url` may be undefined (missing column). A missing type is kept (can't judge). */
export function isEmailRecord(r: { type?: string; kind?: string; url?: string }): boolean {
  const t = (r.type ?? "").trim().toLowerCase();
  if (t === "") return true;
  if (t === "email") return true;
  if (r.kind && /email/i.test(r.kind)) return true;
  const u = (r.url ?? "").trim();
  if (/^(mailto:|message:)/i.test(u)) return true;
  return false;
}

/** Same predicate as a JXA fragment (embedded into scripts). Expects `t`, `k`, `u` variables. */
export const JXA_IS_EMAIL = `function isEmail(t, k, u) {
  if (!t) return true;
  if (String(t).toLowerCase() === "email") return true;
  if (k && /email/i.test(String(k))) return true;
  if (u && /^(mailto:|message:)/i.test(String(u).trim())) return true;
  return false;
}`;
