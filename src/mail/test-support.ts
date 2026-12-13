/** Test helpers: in-memory MailStore and a canned-JSON fake JXA executor. */
import type { JxaExecutor } from "../jxa/executor.js";
import type { ReconRow, ReconScope, DtLink, DbRepairReport, MailChunkInput, MailFilter, MailRecord, MailStore, MailStatus } from "./types.js";
import type { RawMail } from "./ingest.js";

export class MemStore implements MailStore {
  readonly backend = "sqlite" as const;
  mails = new Map<string, MailRecord>();
  chunks = new Map<string, MailChunkInput[]>();
  state = new Map<string, string>();
  writes = 0;
  location(): string { return ":memory:"; }
  async init(): Promise<void> {}
  async upsertMail(m: MailRecord): Promise<void> { this.writes++; this.mails.set(m.id, m); }
  async replaceChunks(id: string, c: MailChunkInput[]): Promise<void> { this.writes++; this.chunks.set(id, c); }
  async hasMail(id: string): Promise<boolean> { return this.mails.has(id); }
  async missingIds(ids: string[]): Promise<string[]> { return ids.filter((i) => !this.mails.has(i)); }
  async chunksToEmbed(limit: number): Promise<{ mailId: string; seq: number; text: string }[]> {
    const out: { mailId: string; seq: number; text: string }[] = [];
    for (const [mailId, cs] of this.chunks) for (const c of cs) if (!c.vec) out.push({ mailId, seq: c.seq, text: c.text });
    return out.slice(0, limit);
  }
  async setVector(id: string, seq: number, vec: Float32Array, model: string): Promise<void> {
    const c = this.chunks.get(id)?.find((x) => x.seq === seq);
    if (c) { c.vec = vec; c.model = model; }
  }
  async search(_q: string, _v: Float32Array | null, _f: MailFilter, _l: number): Promise<never[]> { return []; }
  async byAddress(a: string, o: { since?: string; limit?: number }): Promise<MailRecord[]> {
    return [...this.mails.values()]
      .filter((m) => m.fromAddr === a || m.to.includes(a) || m.cc.includes(a))
      .filter((m) => !o.since || m.date >= o.since)
      .slice(0, o.limit ?? 50);
  }
  async status(model: string): Promise<MailStatus> {
    const all = [...this.chunks.values()].flat();
    const byKind: Record<string, number> = {};
    for (const m of this.mails.values()) byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
    return {
      backend: "sqlite", location: ":memory:", mails: this.mails.size, chunks: all.length,
      embeddedChunks: all.filter((c) => c.vec).length, missingChunks: all.filter((c) => !c.vec).length,
      mailsWithoutChunks: [...this.mails.keys()].filter((i) => !(this.chunks.get(i)?.length)).length,
      byKind, models: {}, configuredModel: model, modelMismatch: false, oldest: "", newest: "", implausibleDates: 0, byDb: {},
    };
  }
  async getState(k: string): Promise<string | undefined> { return this.state.get(k); }
  async setState(k: string, v: string): Promise<void> { this.writes++; this.state.set(k, v); }
  async exportPage(): Promise<{ mails: MailRecord[]; chunks: MailChunkInput[] }> { return { mails: [], chunks: [] }; }
  async headerPage(after: string, limit: number): Promise<MailRecord[]> {
    return [...this.mails.values()].filter((m) => m.id > after).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit);
  }
  async repairDbNames(execute: boolean): Promise<DbRepairReport> { return { executed: execute, badRows: 0, fixable: 0, unresolved: 0, byDb: {} }; }
  async setKinds(u: { id: string; kind: MailRecord["kind"] }[]): Promise<void> { for (const x of u) { const m = this.mails.get(x.id); if (m) m.kind = x.kind; } }
  async unlinkedPage(after: string, limit: number): Promise<MailRecord[]> {
    return [...this.mails.values()].filter((m) => !m.dtUuid && m.id > after).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit);
  }
  links = new Map<string, DtLink>();
  async setDtLinks(ls: DtLink[]): Promise<void> {
    for (const l of ls) { this.links.set(l.id, l); const m = this.mails.get(l.id); if (m) { m.db = l.db; m.dtUuid = l.dtUuid; this.loc.set(l.id, { ...this.loc.get(l.id), dtDatabase: l.dtDatabase, dtLocation: l.dtLocation, dtPath: l.dtPath }); } }
  }
  /** location fields per id (tests set these; absent = empty) */
  loc = new Map<string, { dtDatabase?: string; dtLocation?: string; dtPath?: string; added?: string }>();
  private recon(m: MailRecord): ReconRow {
    const l = this.loc.get(m.id);
    return { id: m.id, db: m.db, dtUuid: m.dtUuid, dtDatabase: l?.dtDatabase ?? "", dtLocation: l?.dtLocation ?? "", dtPath: l?.dtPath ?? "" };
  }
  async reconcilePage(after: string, limit: number, s: ReconScope): Promise<ReconRow[]> {
    return [...this.mails.values()]
      .filter((m) => m.dtUuid && m.id > after)
      .filter((m) => !s.dbs || (s.alwaysDbs ?? []).includes(m.db) || (s.dbs.includes(m.db) && (!s.since || (this.loc.get(m.id)?.added ?? m.date) >= s.since)))
      .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit).map((m) => this.recon(m));
  }
  async rowsByIds(ids: string[]): Promise<ReconRow[]> { return ids.map((i) => this.mails.get(i)).filter((m): m is MailRecord => !!m).map((m) => this.recon(m)); }
  async deleteMails(ids: string[]): Promise<void> { for (const i of ids) { this.mails.delete(i); this.chunks.delete(i); } }
  async importPage(): Promise<void> {}
  async close(): Promise<void> {}
}

export interface FakeDt {
  open: string[];
  /** archive path -> database name */
  archives: Record<string, string>;
  mails: Record<string, RawMail[]>;
  /** database name that throws on batch read */
  failDb?: string;
  /** error message thrown for failDb (default "boom") */
  failMsg?: string;
  /** record location by uuid for reconcile-read (default: record of dt.mails in its database, location "/") ; null = gone */
  records?: Record<string, { database: string; location?: string; path?: string; url?: string; trash?: boolean } | null>;
  /** probe throws (DEVONthink unreachable) */
  unreachable?: boolean;
}

/** Fake DEVONthink: dispatches on the /*OP:...*​/ marker of the JXA script. */
export class FakeExecutor implements JxaExecutor {
  log: string[] = [];
  /** index/text reads (kept apart from open/close in log) */
  calls: string[] = [];
  probes = 0;
  constructor(public dt: FakeDt) {}
  run(script: string): { stdout: string; stderr: string } {
    const op = /\/\*OP:([a-z-]+)\*\//.exec(script)?.[1] ?? "";
    const lit = (name: string): string => {
      const m = new RegExp(`var ${name} = ("(?:[^"\\\\]|\\\\.)*"|\\d+);`).exec(script);
      return m ? (JSON.parse(m[1]) as string) : "";
    };
    let out: unknown;
    if (op === "probe") {
      this.probes++;
      if (this.dt.unreachable) throw new Error("Not connected to DEVONthink");
      out = "DEVONthink 3";
    } else if (op === "list-dbs") out = this.dt.open;
    else if (op === "open-archive") {
      const p = lit("p");
      const name = this.dt.archives[p];
      this.log.push(`open ${name}`);
      this.dt.open.push(name);
      out = { name, wasOpen: false };
    } else if (op === "close-db") {
      const n = lit("n");
      this.log.push(`close ${n}`);
      this.dt.open = this.dt.open.filter((x) => x !== n);
      out = { closed: n };
    } else if (op === "mail-index") {
      const db = lit("dbName");
      if (this.dt.failDb === db) throw new Error(this.dt.failMsg ?? "boom");
      this.calls.push(`index ${db}`);
      const ms = this.dt.mails[db] ?? [];
      out = {
        uuid: ms.map((r) => r.uuid), added: ms.map((r) => r.added), date: ms.map((r) => r.date ?? ""),
        name: ms.map((r) => r.name ?? ""), path: ms.map((r) => r.path ?? ""),
      };
    } else if (op === "reconcile-read") {
      const uuids = JSON.parse(/var uuids = (\[.*\]);/.exec(script)![1]) as string[];
      const recs: Record<string, unknown> = {};
      for (const u of uuids) {
        if (this.dt.records && u in this.dt.records) { const r = this.dt.records[u]; recs[u] = r && { location: "/", path: "", url: "", trash: false, ...r }; continue; }
        const db = Object.keys(this.dt.mails).find((d) => this.dt.mails[d].some((m) => m.uuid === u));
        recs[u] = db ? { database: db, location: "/", path: "", url: "", trash: false } : null;
      }
      out = { open: this.dt.open, recs };
    } else if (op === "mail-text") {
      const db = lit("dbName");
      const uuids = JSON.parse(/var uuids = (\[.*\]);/.exec(script)![1]) as string[];
      this.calls.push(`text ${uuids.join(",")}`);
      out = uuids.map((u) => {
        const r = (this.dt.mails[db] ?? []).find((m) => m.uuid === u)!;
        return { uuid: u, text: r.text, rawHeaders: r.rawHeaders };
      });
    } else throw new Error("unknown op " + op);
    return { stdout: JSON.stringify(out), stderr: "" };
  }
}

export function raw(uuid: string, added: string, headers: string, text = "hello body text"): RawMail {
  return { uuid, added, rawHeaders: headers, text };
}
