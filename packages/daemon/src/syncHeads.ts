/**
 * What moved in this database, for the machines that keep a copy of it.
 *
 * Another machine asks "what changed since revision N?" every few seconds, so
 * the question must cost nothing on a database of gigabytes. The answer is one
 * small table with a row for each thread and each project, and triggers keep
 * it: no caller in the engine can write a row and forget to say so.
 *
 * - `rev` moves on every write to the thread, its items or its transcript. It
 *   counts over the whole table, so one number is a cursor for everything.
 * - `epoch` moves when a row is *taken away*: a revert, a `/clear`. A caller
 *   that holds another epoch starts again from the first row.
 *
 * Inside one epoch the cursor of a part is the `rowid`. `INSERT OR REPLACE`
 * gives a row that was written again a new and higher rowid, so "every rowid
 * after mine" is every new item and every item that changed. SQLite can give a
 * freed rowid out again, but only one above every row that is left, and the
 * rows the caller read are left while the epoch stands. `REPLACE` does not
 * fire a delete trigger (`recursive_triggers` is off), so an item that streams
 * does not move the epoch.
 */
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gzip as gzipCb } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type { Project, SyncChanges, SyncPart, Thread } from "@covey/protocol";

const gzip = promisify(gzipCb);

/** The most text one part carries, before the gzip. A single larger row still goes, alone. */
export const SYNC_PART_BYTES = 2 * 1024 * 1024;

const NEXT_REV = "(SELECT COALESCE(MAX(rev), 0) + 1 FROM sync_heads)";

function bump(kind: string, id: string, epoch: 0 | 1): string {
  return `INSERT INTO sync_heads(kind, id, rev, epoch) VALUES('${kind}', ${id}, ${NEXT_REV}, ${epoch})
    ON CONFLICT(kind, id) DO UPDATE SET rev = ${NEXT_REV}, epoch = epoch + ${epoch};`;
}

/** Make the table and its triggers, and give a row to everything that was here before them. */
export function makeSyncHeads(sql: DatabaseSync): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS sync_store (id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_heads (
      kind TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, epoch INTEGER NOT NULL,
      PRIMARY KEY (kind, id));
    CREATE INDEX IF NOT EXISTS sync_heads_rev ON sync_heads(rev);
    CREATE TRIGGER IF NOT EXISTS sync_project_put AFTER INSERT ON projects BEGIN ${bump("project", "NEW.id", 0)} END;
    CREATE TRIGGER IF NOT EXISTS sync_project_gone AFTER DELETE ON projects BEGIN ${bump("project", "OLD.id", 0)} END;
    CREATE TRIGGER IF NOT EXISTS sync_thread_put AFTER INSERT ON threads BEGIN ${bump("thread", "NEW.id", 0)} END;
    CREATE TRIGGER IF NOT EXISTS sync_thread_gone AFTER DELETE ON threads BEGIN ${bump("thread", "OLD.id", 1)} END;
    CREATE TRIGGER IF NOT EXISTS sync_item_put AFTER INSERT ON items BEGIN ${bump("thread", "NEW.thread_id", 0)} END;
    CREATE TRIGGER IF NOT EXISTS sync_item_gone AFTER DELETE ON items BEGIN ${bump("thread", "OLD.thread_id", 1)} END;
    CREATE TRIGGER IF NOT EXISTS sync_line_put AFTER INSERT ON transcripts BEGIN ${bump("thread", "NEW.project_key", 0)} END;
    CREATE TRIGGER IF NOT EXISTS sync_line_gone AFTER DELETE ON transcripts BEGIN ${bump("thread", "OLD.project_key", 1)} END;
  `);
  if (sql.prepare("SELECT 1 FROM sync_store").get()) return;
  // The first start with this table: every row that was here has a revision now.
  sql.exec("INSERT OR IGNORE INTO sync_heads(kind, id, rev, epoch) SELECT 'project', id, 1, 0 FROM projects");
  sql.exec("INSERT OR IGNORE INTO sync_heads(kind, id, rev, epoch) SELECT 'thread', id, 1, 0 FROM threads");
  sql.prepare("INSERT INTO sync_store(id) VALUES(?)").run(randomUUID());
}

/** Every thread and project that moved after `since`, or all of them for a caller that read another database. */
export function syncChanges(sql: DatabaseSync, fleet: string | null, since: number, store?: string): SyncChanges {
  const own = String((sql.prepare("SELECT id FROM sync_store").get() as { id: string }).id);
  // A database that came back from a backup has the same id and is behind its
  // reader, so the reader gets all of it again.
  const top = (sql.prepare("SELECT COALESCE(MAX(rev), 0) AS n FROM sync_heads").get() as { n: number }).n;
  const from = store === own && since <= top ? since : 0;
  const rows = sql.prepare(`
    SELECT h.kind, h.id, h.rev, t.json AS thread, p.json AS project FROM sync_heads h
    LEFT JOIN threads t ON h.kind = 'thread' AND t.id = h.id
    LEFT JOIN projects p ON h.kind = 'project' AND p.id = h.id
    WHERE h.rev > ? ORDER BY h.rev`).all(from) as { kind: string; id: string; rev: number; thread: string | null; project: string | null }[];
  const out: SyncChanges = { store: own, fleet, rev: from, threads: [], projects: [] };
  for (const r of rows) {
    out.rev = r.rev;
    if (r.kind === "thread") out.threads.push({ id: r.id, rev: r.rev, thread: r.thread ? (JSON.parse(r.thread) as Thread) : null });
    else out.projects.push({ id: r.id, project: r.project ? (JSON.parse(r.project) as Project) : null });
  }
  return out;
}

/** The epoch of a thread. The session is part of it, because the transcript is that session's. */
function epochOf(sql: DatabaseSync, threadId: string): { epoch: string; session: string } | null {
  const r = sql.prepare("SELECT h.epoch, t.session_id AS session FROM threads t JOIN sync_heads h ON h.kind = 'thread' AND h.id = t.id WHERE t.id = ?").get(threadId) as { epoch: number; session: string } | undefined;
  return r ? { epoch: `${r.epoch}:${r.session}`, session: r.session } : null;
}

/**
 * The rowids of one part after a cursor, and the row behind one. Two steps, so
 * that the sort holds numbers and never the text of a long conversation. The
 * index is named: without it SQLite may walk the table by rowid, which reads
 * the rows of every other thread.
 */
const PARTS = {
  items: {
    ids: "SELECT rowid AS n FROM items INDEXED BY items_thread_seq WHERE thread_id = ? AND rowid > ? ORDER BY rowid",
    row: "SELECT json FROM items WHERE rowid = ?",
  },
  transcript: {
    ids: "SELECT rowid AS n FROM transcripts INDEXED BY transcripts_key WHERE project_key = ? AND session_id = ? AND subpath = '' AND rowid > ? ORDER BY rowid",
    row: "SELECT json FROM transcripts WHERE rowid = ?",
  },
} as const;

/**
 * One part of a conversation, or null when the thread is not here. The lines
 * of a subagent do not go: its answer is in the main transcript already, and
 * on a real machine they are most of the bytes.
 */
export async function syncPart(sql: DatabaseSync, part: keyof typeof PARTS, q: { threadId: string; epoch?: string; cursor: number }, maxBytes = SYNC_PART_BYTES): Promise<SyncPart | null> {
  const now = epochOf(sql, q.threadId);
  if (!now) return null;
  const cursor = q.epoch === now.epoch ? q.cursor : 0;
  const args = part === "items" ? [q.threadId, cursor] : [q.threadId, now.session, cursor];
  const ids = sql.prepare(PARTS[part].ids).all(...args) as { n: number }[];
  const read = sql.prepare(PARTS[part].row);
  const rows: string[] = [];
  let bytes = 0;
  let last = cursor;
  let more = false;
  for (const { n } of ids) {
    const { json } = read.get(n) as { json: string };
    if (rows.length > 0 && bytes + json.length > maxBytes) { more = true; break; }
    rows.push(json);
    bytes += json.length;
    last = n;
  }
  // The rows are JSON already, so the array is a join and not a second parse.
  const data = rows.length ? (await gzip(`[${rows.join(",")}]`)).toString("base64") : "";
  return { epoch: now.epoch, fromStart: cursor === 0, cursor: last, more, count: rows.length, data };
}
