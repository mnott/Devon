/** mail/kind.ts — header-derived mail kind (port of rolodex core/mailkind.ts without contact/owner logic). */
import type { MailKind } from "./types.js";

export interface KindHeaders {
  from?: string;
  to?: string[];
  cc?: string[];
  listId?: string;
  precedence?: string;
  autoSubmitted?: string;
  listUnsubscribe?: string;
  contentType?: string;
  subject?: string;
}

const PLATFORM_SENDERS = new Set([
  "mail.linkedin.com", "noreply.github.com", "notifications.github.com", "calendar.google.com",
  "teams.microsoft.com", "docusign.net", "facebookmail.com", "jira.com", "sharepointonline.com",
]);
const SYSTEM_LOCAL_RE = /^(noreply|no-reply|donotreply|do-not-reply|don\.not\.reply|noreplies|notifications?|mailer|maildaemon|postmaster|bounce[s]?|abuse|spam|auto[s]?response|robot)\b/i;
const CAL_PREFIX_RE = /^\s*(accepted|declined|tentative|invitation|updated invitation|canceled|cancelled|angenommen|abgelehnt|einladung|aktualisierte einladung|abgesagt|accepté|refusé|annulé)\s*:/i;

function firstAddr(raw: string | undefined): { addr: string; domain: string } {
  const m = /<([^>@]+@[^>]+)>/.exec(raw ?? "") ?? /([^@\s<>,]+@[^@\s<>,]+)/.exec(raw ?? "");
  const addr = (m ? m[1] : "").trim().toLowerCase();
  const at = addr.lastIndexOf("@");
  return { addr, domain: at >= 0 ? addr.slice(at + 1) : "" };
}

export function isSystemSender(from: string | undefined): boolean {
  const { addr, domain } = firstAddr(from);
  if (!addr) return false;
  return SYSTEM_LOCAL_RE.test(addr.split("@")[0] ?? "") || PLATFORM_SENDERS.has(domain);
}

export function classifyKind(h: KindHeaders): MailKind {
  const ct = (h.contentType ?? "").toLowerCase();
  if (/text\/calendar/.test(ct) || /method\s*=\s*(request|reply|cancel)/.test(ct)) return "calendar";
  if (CAL_PREFIX_RE.test((h.subject ?? "").trim())) return "calendar";

  if ((h.listUnsubscribe ?? "").trim()) return "bulk";
  if ((h.listId ?? "").trim()) return "bulk";
  if (/^(bulk|list|junk)$/.test((h.precedence ?? "").trim().toLowerCase())) return "bulk";
  const auto = (h.autoSubmitted ?? "").trim().toLowerCase();
  if (auto && auto !== "no") return "notification";
  if (isSystemSender(h.from)) return "notification";

  const rcpt = [...(h.to ?? []), ...(h.cc ?? [])].join(",").match(/@/g)?.length ?? 0;
  if (rcpt >= 5) return "broadcast";
  return "person";
}
