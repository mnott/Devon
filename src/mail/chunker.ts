/** mail/chunker.ts — body cleaning, chunking and the text quality gate (rules ported from rolodex). */

const NUL = /\u0000/g;

/** Lines that open a reply/forward header ("On ... wrote:", German/French variants, Outlook "From:" blocks). */
function isReplyHeaderAt(lines: string[], i: number): boolean {
  const l = lines[i].trim();
  if (/^(on|am|le|el|il)\s.+\s(wrote|schrieb|a écrit|escribió|ha scritto)\s*:?$/i.test(l)) return true;
  if (/^(on|am|le)\s.+/i.test(l) && i + 1 < lines.length && /(wrote|schrieb|a écrit)\s*:\s*$/i.test(`${l} ${lines[i + 1].trim()}`)) return true;
  if (/^-{2,}\s*(original message|ursprüngliche nachricht|forwarded message|weitergeleitete nachricht)\s*-{2,}$/i.test(l)) return true;
  if (/^(from|von|de):\s.+/i.test(l) && /^(sent|gesendet|date|datum|envoy[ée]):/i.test(lines[i + 1]?.trim() ?? "")) return true;
  return false;
}

/** Strip quoted lines, reply headers + everything after, signature after "-- ", NUL; collapse whitespace. */
export function cleanBody(text: string): string {
  const lines = text.replace(NUL, "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^--\s?$/.test(lines[i])) break; // signature delimiter "-- "
    if (isReplyHeaderAt(lines, i)) break;
    if (/^\s*>/.test(lines[i])) continue;
    out.push(lines[i]);
  }
  return out
    .join("\n")
    .split("\n")
    .map((l) => l.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Sentence/paragraph-aware chunks of ~max chars with ~overlap chars carried over; quality-gate failures dropped. */
export function chunkText(text: string, opts: { max?: number; overlap?: number } = {}): string[] {
  const max = opts.max ?? 1200;
  const overlap = Math.min(opts.overlap ?? 150, Math.floor(max / 2));
  const t = text.replace(NUL, "").trim();
  if (!t) return [];
  const units: string[] = [];
  for (const p of t.split(/(?<=[.!?:;])\s+|\n+/).filter(Boolean)) {
    if (p.length <= max) units.push(p);
    else for (let i = 0; i < p.length; i += max - overlap) units.push(p.slice(i, i + max));
  }
  const chunks: string[] = [];
  let cur = "";
  for (const u of units) {
    if (cur && cur.length + 1 + u.length > max) {
      chunks.push(cur);
      const tail = cur.length > overlap ? cur.slice(cur.length - overlap).replace(/^\S*\s/, "") : "";
      cur = tail ? `${tail} ${u}` : u;
    } else cur = cur ? `${cur} ${u}` : u;
  }
  if (cur) chunks.push(cur);
  return chunks.filter((c) => textQuality(c).ok);
}

/** Quality gate (rolodex mailbody.textQuality): ok=false when >5% replacement/control chars or letters/digits <40% of non-space chars. */
export function textQuality(raw: string): { ok: boolean; text: string } {
  const ctl = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD\uFFFE\uFFFF]/g;
  const bad = (raw.match(ctl) ?? []).length;
  const text = raw.replace(ctl, "");
  if (!text.trim()) return { ok: raw.trim() === "", text: "" };
  if (bad > raw.length * 0.05) return { ok: false, text };
  const body = text.replace(/([_\-=.*~#])(\s?\1){2,}/g, " ");
  const nonSpace = body.replace(/\s/g, "").length;
  const letters = (body.match(/[\p{L}\p{N}]/gu) ?? []).length;
  return { ok: letters >= nonSpace * 0.4, text };
}
