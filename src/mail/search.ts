import type { Embedder, MailHit, MailStatus, MailStore } from "./types.js";
export async function searchMail(_s: MailStore, _e: Embedder, _q: { query: string; person?: string; company?: string; since?: string; addresses?: string[]; limit?: number }): Promise<{ hits: MailHit[]; degraded?: string }> { return { hits: [] }; }
export async function mailStatus(s: MailStore, e: Embedder): Promise<MailStatus> { return s.status(e.model); }
