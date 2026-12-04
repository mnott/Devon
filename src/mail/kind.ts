import type { MailKind } from "./types.js";
export function classifyKind(h: { from: string; to: string[]; cc: string[]; listId: string; precedence: string; autoSubmitted: string; listUnsubscribe: string; contentType: string; subject: string }): MailKind {
  if (/calendar/i.test(h.contentType)) return "calendar";
  if (h.listId) return "list";
  if (/bulk|list|junk/i.test(h.precedence) || h.listUnsubscribe) return "bulk";
  if (h.autoSubmitted && h.autoSubmitted !== "no") return "notification";
  return "person";
}
