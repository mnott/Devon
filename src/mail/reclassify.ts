/** mail/reclassify.ts — re-derive "person" rows as notification/bulk using automated-sender signals. */
import type { MailKind, MailRecord, MailStore } from "./types.js";
import { automatedSenderKind, isSystemSender } from "./kind.js";

export interface ReclassifyResult {
  dryRun: boolean;
  scanned: number;
  changed: number;
  before: Record<string, number>;
  after: Record<string, number>;
  topSenders: { sender: string; kind: MailKind; mails: number }[];
}

const ADDR_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function addresses(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const m of raw.match(ADDR_RE) ?? []) seen.add(m.toLowerCase());
  return [...seen];
}

function fromAddr(m: MailRecord): string {
  return addresses(m.fromAddr)[0] ?? m.fromAddr.trim().toLowerCase();
}

/** Addresses the index has mailed to: to/cc of any mail whose from is not that address. */
function wroteToSet(mails: MailRecord[]): Set<string> {
  const set = new Set<string>();
  for (const m of mails) {
    const from = fromAddr(m);
    for (const a of [...m.to, ...m.cc]) {
      for (const addr of addresses(a)) {
        if (addr !== from) set.add(addr);
      }
    }
  }
  return set;
}

export async function reclassifyKinds(
  store: MailStore,
  opts: { dryRun?: boolean; pageSize?: number } = {},
): Promise<ReclassifyResult> {
  const dryRun = opts.dryRun !== false;
  const pageSize = opts.pageSize ?? 500;

  const mails: MailRecord[] = [];
  let after = "";
  for (;;) {
    const page = await store.headerPage(after, pageSize);
    if (!page.length) break;
    mails.push(...page);
    if (page.length < pageSize) break;
    after = page[page.length - 1].id;
  }

  const wroteTo = wroteToSet(mails);
  const before: Record<string, number> = {};
  const updates: { id: string; kind: MailKind }[] = [];
  for (const m of mails) {
    before[m.kind] = (before[m.kind] ?? 0) + 1;
    if (m.kind !== "person") continue;
    const addr = fromAddr(m);
    if (!addr) continue;
    const kind: MailKind = isSystemSender(addr) ? "notification" : automatedSenderKind(addr, wroteTo.has(addr)) ?? "person";
    if (kind !== "person") updates.push({ id: m.id, kind });
  }

  const byId = new Map(mails.map((m) => [m.id, m]));
  const afterCounts: Record<string, number> = { ...before };
  for (const u of updates) {
    const m = byId.get(u.id)!;
    afterCounts[m.kind] = (afterCounts[m.kind] ?? 1) - 1;
    afterCounts[u.kind] = (afterCounts[u.kind] ?? 0) + 1;
  }

  if (!dryRun && updates.length) {
    for (let i = 0; i < updates.length; i += pageSize) {
      await store.setKinds(updates.slice(i, i + pageSize));
    }
  }

  const updateById = new Map(updates.map((u) => [u.id, u]));
  const senderKind = new Map<string, { kind: MailKind; mails: number }>();
  for (const m of mails) {
    const addr = fromAddr(m);
    if (!addr) continue;
    const u = updateById.get(m.id);
    const kind = u ? u.kind : m.kind;
    const cur = senderKind.get(addr) ?? { kind, mails: 0 };
    cur.mails++;
    senderKind.set(addr, cur);
  }
  const topSenders = [...senderKind.entries()]
    .map(([sender, v]) => ({ sender, kind: v.kind, mails: v.mails }))
    .sort((a, b) => b.mails - a.mails || (a.sender < b.sender ? -1 : 1))
    .slice(0, 20);

  return { dryRun, scanned: mails.length, changed: updates.length, before, after: afterCounts, topSenders };
}
