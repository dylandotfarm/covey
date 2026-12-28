/**
 * The copies this machine keeps of the conversations of other machines.
 *
 * They are in a database of their own, `copies.db` beside `covey.db`. A copy
 * is never a thread of this machine: no watch polls it, no timer fires on it,
 * and no list of the engine can take one for its own. A conversation becomes
 * this machine's only when the reader continues it (`copyEngine.ts`).
 *
 * The items are rows, because a client reads them a page at a time. The
 * transcript is kept as the gzipped parts it arrived in: nothing reads it until
 * the conversation is continued, and then the whole of it is read.
 */
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import type { CopySource, Project, SyncChanges, SyncPart, Thread, TimelineItem } from "@covey/protocol";

/** One thread of a copy with something still to read. */
export interface CopyWant {
  threadId: string;
  /** The revision its row says, which is what it holds once both parts are read. */
  rev: number;
  epoch: string;
  items: number;
  lines: number;
  archived: boolean;
}

/** One conversation, as the copy holds it. */
export interface CopiedThread {
  thread: Thread;
  project: Project;
  /** The items were read at least once. */
  read: boolean;
}

interface SourceRow { machine: string; name: string; store: string | null; rev: number; synced_at: string | null }

export class Copies {
  readonly sql: DatabaseSync;
  /** Why the last try to read each machine failed. Memory only: a restart tries again at once. */
  private errors = new Map<string, string>();

  constructor(dir: string) {
    const file = join(dir, "copies.db");
    this.sql = new DatabaseSync(file);
    this.sql.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sources (
        machine TEXT PRIMARY KEY, name TEXT NOT NULL, store TEXT, rev INTEGER NOT NULL DEFAULT 0, synced_at TEXT);
      CREATE TABLE IF NOT EXISTS projects (
        machine TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (machine, id));
      CREATE TABLE IF NOT EXISTS threads (
        machine TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, archived INTEGER NOT NULL, at TEXT NOT NULL,
        rev INTEGER NOT NULL, have INTEGER NOT NULL DEFAULT 0,
        epoch TEXT NOT NULL DEFAULT '', items INTEGER NOT NULL DEFAULT 0, lines INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (machine, id));
      CREATE TABLE IF NOT EXISTS items (
        machine TEXT NOT NULL, thread TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (machine, thread, id));
      CREATE INDEX IF NOT EXISTS items_seq ON items(machine, thread, seq);
      CREATE TABLE IF NOT EXISTS transcripts (
        machine TEXT NOT NULL, thread TEXT NOT NULL, upto INTEGER NOT NULL, gz BLOB NOT NULL,
        PRIMARY KEY (machine, thread, upto));
    `);
    // The words of every conversation are here, so the lock is that of `covey.db`.
    for (const ext of ["", "-wal", "-shm"]) try { if (existsSync(file + ext)) chmodSync(file + ext, 0o600); } catch { /* a mount with no modes */ }
  }

  close(): void { this.sql.close(); }

  private transaction(fn: () => void): void {
    this.sql.exec("BEGIN");
    try { fn(); this.sql.exec("COMMIT"); } catch (e) { this.sql.exec("ROLLBACK"); throw e; }
  }

  // ---- what the sync writes ------------------------------------------------

  /** Where to ask `machine` from. */
  cursor(machine: string): { rev: number; store?: string } {
    const r = this.sql.prepare("SELECT rev, store FROM sources WHERE machine = ?").get(machine) as { rev: number; store: string | null } | undefined;
    return { rev: r?.rev ?? 0, ...(r?.store ? { store: r.store } : {}) };
  }

  /**
   * Take the rows of what changed. Their content is read after, thread by
   * thread, so the whole list of conversations is here within a moment of the
   * first contact, and a stop half way through loses only the reading.
   */
  takeChanges(machine: string, name: string, c: SyncChanges): void {
    const at = this.cursor(machine);
    this.transaction(() => {
      if (at.store && (at.store !== c.store || c.rev < at.rev)) this.startAgain(machine, c);
      this.sql.prepare("INSERT INTO sources(machine, name) VALUES(?, ?) ON CONFLICT(machine) DO UPDATE SET name = excluded.name").run(machine, name);
      for (const p of c.projects) {
        if (p.project) this.sql.prepare("INSERT OR REPLACE INTO projects(machine, id, json) VALUES(?, ?, ?)").run(machine, p.id, JSON.stringify(p.project));
        else this.sql.prepare("DELETE FROM projects WHERE machine = ? AND id = ?").run(machine, p.id);
      }
      const put = this.sql.prepare(`INSERT INTO threads(machine, id, json, archived, at, rev) VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(machine, id) DO UPDATE SET json = excluded.json, archived = excluded.archived, at = excluded.at, rev = excluded.rev`);
      for (const { id, rev, thread } of c.threads) {
        // A thread that moved is copied from the machine it moved to, and a
        // reviewer is covey's own machinery: its words are on the pull request.
        if (!thread || thread.movedTo || thread.reviewOf) this.dropThread(machine, id);
        else put.run(machine, id, JSON.stringify(thread), thread.archivedAt ? 1 : 0, thread.lastMessageAt ?? thread.createdAt, rev);
      }
      this.sql.prepare("UPDATE sources SET rev = ?, store = ? WHERE machine = ?").run(c.rev, c.store, machine);
    });
  }

  /**
   * The machine has another database, or an older one, and `c` is all of it.
   * What it does not hold goes. The words of the rest stay readable until each
   * thread is read again, because no epoch is the empty one.
   */
  private startAgain(machine: string, c: SyncChanges): void {
    const kept = new Set(c.threads.map((t) => t.id));
    for (const { id } of this.sql.prepare("SELECT id FROM threads WHERE machine = ?").all(machine) as { id: string }[]) if (!kept.has(id)) this.dropThread(machine, id);
    this.sql.prepare("UPDATE threads SET have = 0, epoch = '' WHERE machine = ?").run(machine);
    this.sql.prepare("DELETE FROM projects WHERE machine = ?").run(machine);
  }

  private dropThread(machine: string, id: string): void {
    this.sql.prepare("DELETE FROM threads WHERE machine = ? AND id = ?").run(machine, id);
    this.clearContent(machine, id);
  }

  private clearContent(machine: string, id: string): void {
    this.sql.prepare("DELETE FROM items WHERE machine = ? AND thread = ?").run(machine, id);
    this.sql.prepare("DELETE FROM transcripts WHERE machine = ? AND thread = ?").run(machine, id);
  }

  /** The next thread to read: a live one first, then the one somebody wrote to last. */
  nextWant(machine: string): CopyWant | null {
    const r = this.sql.prepare("SELECT id, rev, epoch, items, lines, archived FROM threads WHERE machine = ? AND have < rev ORDER BY archived, at DESC LIMIT 1").get(machine) as
      { id: string; rev: number; epoch: string; items: number; lines: number; archived: number } | undefined;
    return r ? { threadId: r.id, rev: r.rev, epoch: r.epoch, items: r.items, lines: r.lines, archived: r.archived === 1 } : null;
  }

  /**
   * Write one part down. A part of another epoch that starts at the first row
   * replaces both parts, because the rows that went may be in either.
   */
  takePart(machine: string, threadId: string, part: "items" | "transcript", p: SyncPart): void {
    this.transaction(() => {
      const held = this.sql.prepare("SELECT epoch FROM threads WHERE machine = ? AND id = ?").get(machine, threadId) as { epoch: string } | undefined;
      if (!held) return;
      if (held.epoch !== p.epoch) {
        this.clearContent(machine, threadId);
        this.sql.prepare("UPDATE threads SET epoch = ?, items = 0, lines = 0 WHERE machine = ? AND id = ?").run(p.epoch, machine, threadId);
      }
      if (p.count > 0 && part === "items") {
        const put = this.sql.prepare("INSERT OR REPLACE INTO items(machine, thread, id, seq, json) VALUES(?, ?, ?, ?, ?)");
        for (const i of unpack<TimelineItem>(Buffer.from(p.data, "base64"))) put.run(machine, threadId, i.id, i.seq, JSON.stringify(i));
      } else if (p.count > 0) {
        this.sql.prepare("INSERT OR REPLACE INTO transcripts(machine, thread, upto, gz) VALUES(?, ?, ?, ?)").run(machine, threadId, p.cursor, Buffer.from(p.data, "base64"));
      }
      this.sql.prepare(`UPDATE threads SET ${part === "items" ? "items" : "lines"} = ? WHERE machine = ? AND id = ?`).run(p.cursor, machine, threadId);
    });
  }

  /** Both parts of a thread are read, up to `rev`. */
  wantDone(machine: string, threadId: string, rev: number): void {
    this.sql.prepare("UPDATE threads SET have = ? WHERE machine = ? AND id = ?").run(rev, machine, threadId);
  }

  /** The last try read everything there was, or why it did not. */
  tried(machine: string, name: string, error: string | null, at: string): void {
    if (error) this.errors.set(machine, error); else this.errors.delete(machine);
    this.sql.prepare("INSERT INTO sources(machine, name) VALUES(?, ?) ON CONFLICT(machine) DO NOTHING").run(machine, name);
    if (!error) this.sql.prepare("UPDATE sources SET synced_at = ? WHERE machine = ?").run(at, machine);
  }

  /** Drop every word of a machine. */
  forget(machine: string): void {
    this.errors.delete(machine);
    this.transaction(() => { for (const t of ["items", "transcripts", "threads", "projects", "sources"]) this.sql.prepare(`DELETE FROM ${t} WHERE machine = ?`).run(machine); });
  }

  // ---- what a client reads -------------------------------------------------

  sources(): CopySource[] {
    const count = this.sql.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(have < rev), 0) AS behind FROM threads WHERE machine = ?");
    return (this.sql.prepare("SELECT * FROM sources ORDER BY name").all() as unknown as SourceRow[]).map((r) => {
      const n = count.get(r.machine) as { n: number; behind: number };
      return { machineId: r.machine, name: r.name, syncedAt: r.synced_at, threads: Number(n.n), behind: Number(n.behind), error: this.errors.get(r.machine) ?? null };
    });
  }

  projects(machine: string): Project[] {
    return (this.sql.prepare("SELECT json FROM projects WHERE machine = ?").all(machine) as { json: string }[]).map((r) => JSON.parse(r.json) as Project);
  }

  threads(machine: string): Thread[] {
    return (this.sql.prepare("SELECT json FROM threads WHERE machine = ?").all(machine) as { json: string }[]).map((r) => JSON.parse(r.json) as Thread);
  }

  thread(machine: string, id: string): CopiedThread | null {
    const r = this.sql.prepare(`SELECT t.json, t.have, p.json AS project FROM threads t
      JOIN projects p ON p.machine = t.machine AND p.id = json_extract(t.json, '$.projectId') WHERE t.machine = ? AND t.id = ?`).get(machine, id) as { json: string; have: number; project: string } | undefined;
    return r ? { thread: JSON.parse(r.json) as Thread, project: JSON.parse(r.project) as Project, read: r.have > 0 } : null;
  }

  items(machine: string, id: string, limit?: number, beforeSeq?: number): { items: TimelineItem[]; hasMore: boolean } {
    const max = limit ?? Number.MAX_SAFE_INTEGER - 1;
    const rows = this.sql.prepare("SELECT json FROM items WHERE machine = ? AND thread = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
      .all(machine, id, beforeSeq ?? Number.MAX_SAFE_INTEGER, max + 1) as { json: string }[];
    return { hasMore: rows.length > max, items: rows.slice(0, max).reverse().map((r) => JSON.parse(r.json) as TimelineItem) };
  }

  transcript(machine: string, id: string): Record<string, unknown>[] {
    return (this.sql.prepare("SELECT gz FROM transcripts WHERE machine = ? AND thread = ? ORDER BY upto").all(machine, id) as { gz: Uint8Array }[])
      .flatMap((r) => unpack<Record<string, unknown>>(r.gz));
  }
}

function unpack<T>(gz: Uint8Array): T[] {
  return JSON.parse(gunzipSync(gz).toString("utf8")) as T[];
}
