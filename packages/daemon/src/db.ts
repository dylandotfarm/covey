import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  ShellRunItem,
  Project,
  Run,
  SecretScope,
  Thread,
  TimelineItem,
  ShellEvent,
  ThreadEvent,
  ShellEventBody,
  SlashCommandInfo,
  ModelCounts,
  TurnRecord,
  UsageGroup,
  UsageGroupBy,
  UsageTotals,
  JournalEvent,
  EventActionRecord,
  EventsQuery,
  JournalEntry,
} from "@covey/protocol";
import type { ExtensionRecord } from "./extensions.js";
import type { SourceState } from "./sources.js";
import type { PanelStored } from "./panels.js";
import { makeSyncHeads } from "./syncHeads.js";

/**
 * SQLite persistence using Node's built-in sqlite (no native deps).
 *
 * Tables:
 *  projects / threads / items       — current state (projections)
 *  runs                             — a named group of threads with one goal
 *  turns                            — one row per finished turn (usage)
 *  shell_events / thread_events     — append log with seq for replay
 *  transcripts                      — SDK SessionStore mirror (raw JSONL rows)
 *  command_receipts                 — idempotency for retried commands
 *  secrets                          — a project's or a thread's environment (#126)
 *  extensions                       — the scope record and approval of each extension (#248)
 *  shared_agreed                    — what a shared folder and a peer last held in common
 *  sync_heads / sync_store          — what moved, for a machine that keeps a copy (`syncHeads.ts`)
 *  events                           — the journal of events and what each one did (#251)
 */
/** Take over the database that the previous name of this program wrote. The
 *  checkpoint empties the write-ahead log first, so the move keeps every turn
 *  that the old name recorded. */
function adoptOldDb(dir: string): void {
  const to = join(dir, "covey.db");
  const from = join(dir, "matui.db");
  if (existsSync(to) || !existsSync(from)) return;
  const old = new DatabaseSync(from);
  old.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  old.close();
  renameSync(from, to);
  for (const ext of ["-wal", "-shm"]) rmSync(from + ext, { force: true });
}

/**
 * Keep the database to the user that owns it.
 *
 * It held the transcripts already; since #126 it holds the secrets of every
 * project as well, so another account on the machine must not be able to read
 * it. A file system that does not carry modes answers with an error, and the
 * daemon goes on — the mode is a lock on a door, not the wall.
 */
function ownerOnly(dir: string): void {
  try {
    chmodSync(dir, 0o700);
    for (const ext of ["", "-wal", "-shm"]) {
      const f = join(dir, `covey.db${ext}`);
      if (existsSync(f)) chmodSync(f, 0o600);
    }
  } catch {
    // Windows, or a mount with no modes. Nothing to do and nothing to say.
  }
}

export class Db {
  readonly sql: DatabaseSync;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    adoptOldDb(dir);
    this.sql = new DatabaseSync(join(dir, "covey.db"));
    this.sql.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;");
    this.migrate();
    this.indexItems();
    makeSyncHeads(this.sql);
    ownerOnly(dir);
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL,
        json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS threads_project ON threads(project_id);
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, seq INTEGER NOT NULL,
        json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS items_thread_seq ON items(thread_id, seq);
      CREATE TABLE IF NOT EXISTS shell_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS thread_events (
        thread_id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (thread_id, seq));
      CREATE TABLE IF NOT EXISTS thread_seq (
        thread_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS transcripts (
        project_key TEXT NOT NULL, session_id TEXT NOT NULL, subpath TEXT NOT NULL DEFAULT '',
        ord INTEGER NOT NULL, uuid TEXT, json TEXT NOT NULL, mtime INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS transcripts_key ON transcripts(project_key, session_id, subpath, ord);
      CREATE UNIQUE INDEX IF NOT EXISTS transcripts_uuid
        ON transcripts(project_key, session_id, subpath, uuid) WHERE uuid IS NOT NULL;
      CREATE TABLE IF NOT EXISTS command_receipts (
        command_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS thread_commands (
        thread_id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_checkpoints (
        thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, before_tree TEXT, after_tree TEXT,
        cwd TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (thread_id, turn_id));
      CREATE TABLE IF NOT EXISTS turns (
        thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, project_id TEXT NOT NULL,
        started_at TEXT NOT NULL, ended_at TEXT NOT NULL, state TEXT NOT NULL,
        model TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        by_model TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (thread_id, turn_id));
      CREATE INDEX IF NOT EXISTS turns_ended ON turns(ended_at);
      CREATE INDEX IF NOT EXISTS turns_project ON turns(project_id, ended_at);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS secrets (
        scope TEXT NOT NULL, owner_id TEXT NOT NULL, key TEXT NOT NULL,
        value TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (scope, owner_id, key));
      CREATE TABLE IF NOT EXISTS extensions (
        name TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at TEXT NOT NULL,
        kind TEXT NOT NULL, thread_id TEXT NOT NULL, batch TEXT NOT NULL, cause TEXT,
        json TEXT NOT NULL, actions TEXT NOT NULL DEFAULT '[]');
      CREATE INDEX IF NOT EXISTS events_thread ON events(thread_id, seq);
      CREATE INDEX IF NOT EXISTS events_at ON events(at);
      CREATE TABLE IF NOT EXISTS source_seen (
        ext TEXT NOT NULL, source TEXT NOT NULL, key TEXT NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL,
        PRIMARY KEY (ext, source, key));
      CREATE TABLE IF NOT EXISTS shared_agreed (
        folder TEXT NOT NULL, peer TEXT NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (folder, peer));
      CREATE TABLE IF NOT EXISTS panel_state (
        ext TEXT NOT NULL, panel TEXT NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (ext, panel));
      CREATE TABLE IF NOT EXISTS source_state (
        ext TEXT NOT NULL, source TEXT NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (ext, source));
    `);
    const cols = (this.sql.prepare("PRAGMA table_info(turn_checkpoints)").all() as any[]).map((c) => c.name);
    if (!cols.includes("user_message_uuid")) this.sql.exec("ALTER TABLE turn_checkpoints ADD COLUMN user_message_uuid TEXT");
    // `updated_at` says which list is the newest, for a thread that borrows one.
    // A row from before the column has no time and sorts last.
    const commandCols = (this.sql.prepare("PRAGMA table_info(thread_commands)").all() as any[]).map((c) => c.name);
    if (!commandCols.includes("updated_at")) this.sql.exec("ALTER TABLE thread_commands ADD COLUMN updated_at TEXT");
  }

  /**
   * The watch tick asks for the pending requests of every thread, and the
   * start asks for the running shell commands. Without these two partial
   * indexes, each question reads every item of every thread. On a machine with
   * 270 MB of items and a busy disk, that scan held the daemon's one thread
   * for minutes, and every client called the machine gone.
   *
   * Each index holds only the few rows that it names. A query uses one only
   * when its WHERE repeats the index's term exactly, so keep the queries in
   * that form. `dbIndex.test.ts` holds them.
   */
  private indexItems() {
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS items_pending ON items(thread_id)
        WHERE json_extract(json,'$.status') = 'pending';
      CREATE INDEX IF NOT EXISTS items_running ON items(thread_id)
        WHERE json_extract(json,'$.status') = 'running';
    `);
  }

  private txDepth = 0;
  /** Re-entrant: nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) { this.txDepth++; try { return fn(); } finally { this.txDepth--; } }
    this.sql.exec("BEGIN");
    this.txDepth = 1;
    try {
      const r = fn();
      this.sql.exec("COMMIT");
      return r;
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    } finally {
      this.txDepth = 0;
    }
  }

  // ---- projects -----------------------------------------------------------
  listProjects(): Project[] {
    return this.sql.prepare("SELECT json FROM projects ORDER BY updated_at DESC").all()
      .map((r: any) => JSON.parse(r.json));
  }
  getProject(id: string): Project | null {
    const r: any = this.sql.prepare("SELECT json FROM projects WHERE id = ?").get(id);
    return r ? JSON.parse(r.json) : null;
  }
  putProject(p: Project) {
    this.sql.prepare("INSERT OR REPLACE INTO projects(id,json,updated_at) VALUES(?,?,?)")
      .run(p.id, JSON.stringify(p), p.updatedAt);
  }
  deleteProject(id: string) {
    this.deleteSecrets("project", id);
    this.sql.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  // ---- secrets (#126) -----------------------------------------------------
  /**
   * The environment a project or a thread holds. This is the one method that
   * reads a value, and only three callers use it: the environment of a
   * session, the redaction of an item, and `covey env exec` over loopback.
   * Everything else asks `secretKeys`.
   */
  secretValues(scope: SecretScope, ownerId: string): Record<string, string> {
    const rows = this.sql.prepare("SELECT key, value FROM secrets WHERE scope = ? AND owner_id = ?").all(scope, ownerId) as any[];
    const out: Record<string, string> = {};
    for (const r of rows) out[String(r.key)] = String(r.value);
    return out;
  }
  /** The names alone, sorted, which is what a `Project` or a `Thread` carries. */
  secretKeys(scope: SecretScope, ownerId: string): string[] {
    return (this.sql.prepare("SELECT key FROM secrets WHERE scope = ? AND owner_id = ? ORDER BY key").all(scope, ownerId) as any[])
      .map((r) => String(r.key));
  }
  /** Name, scope and time, for `secrets.list`. No value. */
  secretRows(scope: SecretScope, ownerId: string): { key: string; updatedAt: string }[] {
    return (this.sql.prepare("SELECT key, updated_at AS updatedAt FROM secrets WHERE scope = ? AND owner_id = ? ORDER BY key").all(scope, ownerId) as any[])
      .map((r) => ({ key: String(r.key), updatedAt: String(r.updatedAt) }));
  }
  putSecret(scope: SecretScope, ownerId: string, key: string, value: string, at: string) {
    this.sql.prepare("INSERT OR REPLACE INTO secrets(scope,owner_id,key,value,updated_at) VALUES(?,?,?,?,?)")
      .run(scope, ownerId, key, value, at);
  }
  removeSecret(scope: SecretScope, ownerId: string, key: string) {
    this.sql.prepare("DELETE FROM secrets WHERE scope = ? AND owner_id = ? AND key = ?").run(scope, ownerId, key);
  }
  deleteSecrets(scope: SecretScope, ownerId: string) {
    this.sql.prepare("DELETE FROM secrets WHERE scope = ? AND owner_id = ?").run(scope, ownerId);
  }

  // ---- the journal of events (#251, step 3) ---------------------------------
  insertEvent(e: JournalEvent, actions: EventActionRecord[]): void {
    this.sql.prepare("INSERT OR IGNORE INTO events(id,at,kind,thread_id,batch,cause,json,actions) VALUES(?,?,?,?,?,?,?,?)")
      .run(e.id, e.at, e.kind, e.thread, e.batch, e.cause, JSON.stringify(e), JSON.stringify(actions));
  }
  setEventActions(id: string, actions: EventActionRecord[]): void {
    this.sql.prepare("UPDATE events SET actions = ? WHERE id = ?").run(JSON.stringify(actions), id);
  }
  getEvent(id: string): JournalEntry | null {
    const r = this.sql.prepare("SELECT json, actions FROM events WHERE id = ?").get(id) as { json: string; actions: string } | undefined;
    return r ? { event: JSON.parse(r.json), actions: JSON.parse(r.actions) } : null;
  }
  /** The newest rows first. A thread may be named by as much of its id as names one. */
  listEvents(q: EventsQuery): JournalEntry[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.thread) { where.push("thread_id LIKE ?"); args.push(`${q.thread.replace(/[%_]/g, "")}%`); }
    if (q.kind) { where.push("kind = ?"); args.push(q.kind); }
    if (q.batch) { where.push("batch = ?"); args.push(q.batch); }
    if (q.since) { where.push("at > ?"); args.push(q.since); }
    const limit = Math.max(1, Math.min(Math.floor(q.limit ?? 50), 1000));
    const rows = this.sql.prepare(`SELECT json, actions FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ${limit}`)
      .all(...args) as { json: string; actions: string }[];
    return rows.map((r) => ({ event: JSON.parse(r.json), actions: JSON.parse(r.actions) }));
  }
  /** Keep rows newer than `before`, and at most `cap` of them. */
  pruneEvents(before: string, cap: number): void {
    this.sql.prepare("DELETE FROM events WHERE at < ?").run(before);
    this.sql.prepare("DELETE FROM events WHERE seq <= COALESCE((SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?), 0)").run(cap);
  }
  /**
   * Mark what a restart cut short. Returns the count of rows, and each `run`
   * action among them, because a command may have run in part and the reader
   * is told.
   */
  interruptEventActions(at: string): { rows: number; runs: { thread: string; rule: string; action: string; kind: string }[] } {
    const rows = this.sql.prepare("SELECT id, thread_id, kind, actions FROM events WHERE actions LIKE '%\"started\"%'").all() as { id: string; thread_id: string; kind: string; actions: string }[];
    const runs: { thread: string; rule: string; action: string; kind: string }[] = [];
    for (const r of rows) {
      const next = (JSON.parse(r.actions) as EventActionRecord[]).map((a) => {
        if (a.state !== "started") return a;
        if (a.action.startsWith("run ") || a.action.startsWith("newThread ")) runs.push({ thread: r.thread_id, rule: a.rule, action: a.action, kind: r.kind });
        return { ...a, state: "interrupted" as const, detail: "the daemon stopped before this action finished", at };
      });
      this.setEventActions(r.id, next);
    }
    return { rows: rows.length, runs };
  }

  // ---- extensions (#248) --------------------------------------------------
  listExtensions(): ExtensionRecord[] {
    return (this.sql.prepare("SELECT json FROM extensions ORDER BY name").all() as { json: string }[]).map((r) => JSON.parse(r.json));
  }
  getExtension(name: string): ExtensionRecord | null {
    const r = this.sql.prepare("SELECT json FROM extensions WHERE name = ?").get(name) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : null;
  }
  putExtension(e: ExtensionRecord) {
    this.sql.prepare("INSERT OR REPLACE INTO extensions(name,json,updated_at) VALUES(?,?,?)").run(e.name, JSON.stringify(e), e.updatedAt);
  }
  deleteExtension(name: string) {
    this.sql.prepare("DELETE FROM extensions WHERE name = ?").run(name);
  }

  // ---- sources (#248, step 5) ---------------------------------------------
  getPanelState(ext: string, panel: string): PanelStored | null {
    const r = this.sql.prepare("SELECT json FROM panel_state WHERE ext = ? AND panel = ?").get(ext, panel) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : null;
  }
  putPanelState(ext: string, panel: string, s: PanelStored) {
    this.sql.prepare("INSERT OR REPLACE INTO panel_state(ext,panel,json) VALUES(?,?,?)").run(ext, panel, JSON.stringify(s));
  }
  clearPanels(ext: string) {
    this.sql.prepare("DELETE FROM panel_state WHERE ext = ?").run(ext);
  }
  /** What the shared folder `folder` and the machine `peer` held in common after their last sync. */
  sharedAgreed(folder: string, peer: string): Record<string, string> {
    const r = this.sql.prepare("SELECT json FROM shared_agreed WHERE folder = ? AND peer = ?").get(folder, peer) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : {};
  }
  putSharedAgreed(folder: string, peer: string, agreed: Record<string, string>) {
    this.sql.prepare("INSERT OR REPLACE INTO shared_agreed(folder,peer,json) VALUES(?,?,?)").run(folder, peer, JSON.stringify(agreed));
  }
  forgetSharedAgreed(folder: string) {
    this.sql.prepare("DELETE FROM shared_agreed WHERE folder = ?").run(folder);
  }
  getSourceState(ext: string, source: string): SourceState | null {
    const r = this.sql.prepare("SELECT json FROM source_state WHERE ext = ? AND source = ?").get(ext, source) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : null;
  }
  putSourceState(ext: string, source: string, s: SourceState) {
    this.sql.prepare("INSERT OR REPLACE INTO source_state(ext,source,json) VALUES(?,?,?)").run(ext, source, JSON.stringify(s));
  }
  /** Which of `keys` this source already made an event for. */
  seenKeys(ext: string, source: string, keys: string[]): Set<string> {
    const q = this.sql.prepare("SELECT 1 FROM source_seen WHERE ext = ? AND source = ? AND key = ?");
    return new Set(keys.filter((k) => q.get(ext, source, k)));
  }
  /** Write the keys down: new ones with `at`, and the ones already there seen again. */
  recordSeen(ext: string, source: string, keys: string[], at: string) {
    const q = this.sql.prepare("INSERT INTO source_seen(ext,source,key,first_at,last_at) VALUES(?,?,?,?,?) ON CONFLICT(ext,source,key) DO UPDATE SET last_at = excluded.last_at");
    for (const k of keys) q.run(ext, source, k, at, at);
  }
  /** Forget keys that no run has printed since `before`: a thing that left the list and came back much later is news again. */
  pruneSeen(ext: string, source: string, before: string) {
    this.sql.prepare("DELETE FROM source_seen WHERE ext = ? AND source = ? AND last_at < ?").run(ext, source, before);
  }
  /** Take the memory of an extension's sources away: the owner moved, or the extension went. */
  clearSources(ext: string) {
    this.sql.prepare("DELETE FROM source_seen WHERE ext = ?").run(ext);
    this.sql.prepare("DELETE FROM source_state WHERE ext = ?").run(ext);
    this.sql.prepare("DELETE FROM panel_state WHERE ext = ?").run(ext);
  }

  // ---- threads ------------------------------------------------------------
  listThreads(): Thread[] {
    return this.sql.prepare("SELECT json FROM threads ORDER BY updated_at DESC").all()
      .map((r: any) => JSON.parse(r.json));
  }
  getThread(id: string): Thread | null {
    const r: any = this.sql.prepare("SELECT json FROM threads WHERE id = ?").get(id);
    return r ? JSON.parse(r.json) : null;
  }
  putThread(t: Thread) {
    this.sql.prepare(
      "INSERT OR REPLACE INTO threads(id,project_id,session_id,json,updated_at) VALUES(?,?,?,?,?)",
    ).run(t.id, t.projectId, t.sessionId, JSON.stringify(t), t.updatedAt);
  }
  deleteThread(id: string) {
    this.deleteSecrets("thread", id);
    this.sql.prepare("DELETE FROM items WHERE thread_id = ?").run(id);
    this.sql.prepare("DELETE FROM thread_commands WHERE thread_id = ?").run(id);
    this.sql.prepare("DELETE FROM thread_events WHERE thread_id = ?").run(id);
    this.sql.prepare("DELETE FROM thread_seq WHERE thread_id = ?").run(id);
    this.sql.prepare("DELETE FROM threads WHERE id = ?").run(id);
  }

  /**
   * The `/` menu last read off the thread's session. `null` means nobody has
   * asked the SDK yet, which is a different answer from an empty list.
   *
   * It is kept out of the thread record on purpose: the shell snapshot carries
   * every thread on the machine, and the sidebar must not pay for a command
   * list per thread.
   */
  threadCommands(threadId: string): SlashCommandInfo[] | null {
    const r: any = this.sql.prepare("SELECT json FROM thread_commands WHERE thread_id = ?").get(threadId);
    return r ? JSON.parse(r.json) : null;
  }
  putThreadCommands(threadId: string, commands: SlashCommandInfo[]) {
    this.sql.prepare("INSERT OR REPLACE INTO thread_commands(thread_id,json,updated_at) VALUES(?,?,?)")
      .run(threadId, JSON.stringify(commands), new Date().toISOString());
  }
  /**
   * The list to lend a thread that has none of its own: the newest one that
   * a session reported for a thread of the same project, else the newest on
   * the machine. The lists differ by a project skill at most, because the
   * user's skills, the plugins and the built-in commands are the same for
   * every session this daemon starts. `null` when no session has ever
   * reported one.
   */
  lentCommands(projectId: string): SlashCommandInfo[] | null {
    const r: any = this.sql.prepare(
      "SELECT c.json FROM thread_commands c JOIN threads t ON t.id = c.thread_id " +
      // A replaced row gets a new rowid, which breaks a tie in the same millisecond.
      "ORDER BY (t.project_id = ?) DESC, c.updated_at DESC, c.rowid DESC LIMIT 1",
    ).get(projectId);
    return r ? JSON.parse(r.json) : null;
  }

  // ---- runs ---------------------------------------------------------------
  /**
   * A run is stored whole, as one JSON row.
   *
   * Its members carry ids that belong to other machines — a thread id on the
   * Pi means nothing in this database — so there is nothing here to normalise
   * into columns and nothing to join against. Oldest first: a run's place in
   * the sidebar should not move while the operator works through it.
   */
  listRuns(): Run[] {
    return this.sql.prepare("SELECT json FROM runs ORDER BY created_at").all()
      .map((r: any) => JSON.parse(r.json));
  }
  getRun(id: string): Run | null {
    const r: any = this.sql.prepare("SELECT json FROM runs WHERE id = ?").get(id);
    return r ? JSON.parse(r.json) : null;
  }
  putRun(r: Run) {
    this.sql.prepare("INSERT OR REPLACE INTO runs(id,json,created_at,updated_at) VALUES(?,?,?,?)")
      .run(r.id, JSON.stringify(r), r.createdAt, r.updatedAt);
  }
  deleteRun(id: string) {
    this.sql.prepare("DELETE FROM runs WHERE id = ?").run(id);
  }

  // ---- items --------------------------------------------------------------
  listItems(threadId: string, limit = 200, beforeSeq?: number): { items: TimelineItem[]; hasMore: boolean } {
    const rows = (beforeSeq === undefined
      ? this.sql.prepare("SELECT json FROM items WHERE thread_id = ? ORDER BY seq DESC LIMIT ?")
          .all(threadId, limit + 1)
      : this.sql.prepare("SELECT json FROM items WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
          .all(threadId, beforeSeq, limit + 1)) as any[];
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).reverse().map((r) => JSON.parse(r.json) as TimelineItem);
    return { items, hasMore };
  }
  getItem(id: string): TimelineItem | null {
    const r: any = this.sql.prepare("SELECT json FROM items WHERE id = ?").get(id);
    return r ? JSON.parse(r.json) : null;
  }
  putItem(item: TimelineItem) {
    this.sql.prepare("INSERT OR REPLACE INTO items(id,thread_id,seq,json) VALUES(?,?,?,?)")
      .run(item.id, item.threadId, item.seq, JSON.stringify(item));
  }
  hasItem(id: string): boolean {
    return this.sql.prepare("SELECT 1 FROM items WHERE id = ?").get(id) !== undefined;
  }
  deleteItem(id: string) {
    this.sql.prepare("DELETE FROM items WHERE id = ?").run(id);
  }
  allItems(threadId: string): TimelineItem[] {
    return (this.sql.prepare("SELECT json FROM items WHERE thread_id = ? ORDER BY seq ASC").all(threadId) as any[])
      .map((r) => JSON.parse(r.json));
  }

  // ---- event logs ---------------------------------------------------------
  appendShellEvent(ev: ShellEventBody): ShellEvent {
    const r: any = this.sql.prepare("INSERT INTO shell_events(json) VALUES(?) RETURNING seq").get(JSON.stringify(ev));
    const full = { ...ev, seq: Number(r.seq) } as ShellEvent;
    this.sql.prepare("UPDATE shell_events SET json = ? WHERE seq = ?").run(JSON.stringify(full), full.seq);
    return full;
  }
  shellSeq(): number {
    const r: any = this.sql.prepare("SELECT COALESCE(MAX(seq),0) AS s FROM shell_events").get();
    return Number(r.s);
  }
  shellEventsAfter(seq: number, limit = 5000): ShellEvent[] {
    return (this.sql.prepare("SELECT json FROM shell_events WHERE seq > ? ORDER BY seq LIMIT ?").all(seq, limit) as any[])
      .map((r) => JSON.parse(r.json));
  }
  nextThreadSeq(threadId: string): number {
    const r: any = this.sql.prepare(
      `INSERT INTO thread_seq(thread_id, seq) VALUES(?, 1)
       ON CONFLICT(thread_id) DO UPDATE SET seq = seq + 1 RETURNING seq`,
    ).get(threadId);
    return Number(r.seq);
  }
  threadSeq(threadId: string): number {
    const r: any = this.sql.prepare("SELECT seq FROM thread_seq WHERE thread_id = ?").get(threadId);
    return r ? Number(r.seq) : 0;
  }
  appendThreadEvent(threadId: string, ev: ThreadEvent) {
    this.sql.prepare("INSERT OR REPLACE INTO thread_events(thread_id,seq,json) VALUES(?,?,?)")
      .run(threadId, ev.seq, JSON.stringify(ev));
    // keep the log bounded; items table is the durable truth
    this.sql.prepare(
      "DELETE FROM thread_events WHERE thread_id = ? AND seq < (SELECT MAX(seq) - 2000 FROM thread_events WHERE thread_id = ?)",
    ).run(threadId, threadId);
  }
  threadEventsAfter(threadId: string, seq: number): ThreadEvent[] | null {
    const oldest: any = this.sql.prepare("SELECT MIN(seq) AS s FROM thread_events WHERE thread_id = ?").get(threadId);
    if (oldest?.s != null && seq + 1 < Number(oldest.s)) return null; // gap too large → resnapshot
    return (this.sql.prepare("SELECT json FROM thread_events WHERE thread_id = ? AND seq > ? ORDER BY seq").all(threadId, seq) as any[])
      .map((r) => JSON.parse(r.json));
  }

  // ---- command receipts ---------------------------------------------------
  receipt(commandId: string): number | null {
    const r: any = this.sql.prepare("SELECT seq FROM command_receipts WHERE command_id = ?").get(commandId);
    return r ? Number(r.seq) : null;
  }
  putReceipt(commandId: string, seq: number) {
    this.sql.prepare("INSERT OR IGNORE INTO command_receipts(command_id,seq,at) VALUES(?,?,?)")
      .run(commandId, seq, new Date().toISOString());
  }

  // ---- turn checkpoints ---------------------------------------------------
  putCheckpoint(c: { threadId: string; turnId: string; beforeTree: string | null; afterTree: string | null; cwd: string; userMessageUuid?: string | null }) {
    const prev = this.getCheckpoint(c.threadId, c.turnId);
    this.sql.prepare(
      "INSERT OR REPLACE INTO turn_checkpoints(thread_id,turn_id,before_tree,after_tree,cwd,at,user_message_uuid) VALUES(?,?,?,?,?,?,?)",
    ).run(c.threadId, c.turnId, c.beforeTree, c.afterTree, c.cwd, prev?.at ?? new Date().toISOString(), c.userMessageUuid ?? prev?.userMessageUuid ?? null);
  }
  getCheckpoint(threadId: string, turnId?: string): { turnId: string; beforeTree: string | null; afterTree: string | null; cwd: string; at: string; userMessageUuid: string | null } | null {
    const sel = "SELECT turn_id AS turnId, before_tree AS beforeTree, after_tree AS afterTree, cwd, at, user_message_uuid AS userMessageUuid FROM turn_checkpoints";
    const r: any = turnId
      ? this.sql.prepare(`${sel} WHERE thread_id=? AND turn_id=?`).get(threadId, turnId)
      : this.sql.prepare(`${sel} WHERE thread_id=? AND after_tree IS NOT NULL ORDER BY at DESC LIMIT 1`).get(threadId);
    return r ?? null;
  }
  checkpointsAfter(threadId: string, at: string): { turnId: string }[] {
    return this.sql.prepare("SELECT turn_id AS turnId FROM turn_checkpoints WHERE thread_id=? AND at>=? ORDER BY at").all(threadId, at) as any[];
  }
  deleteCheckpoint(threadId: string, turnId: string) {
    this.sql.prepare("DELETE FROM turn_checkpoints WHERE thread_id=? AND turn_id=?").run(threadId, turnId);
  }
  /** Delete every item of a thread (`thread.clear`, #16). */
  clearItems(threadId: string) {
    this.sql.prepare("DELETE FROM items WHERE thread_id=?").run(threadId);
  }
  /** Delete items with seq >= fromSeq; returns their ids. */
  deleteItemsFrom(threadId: string, fromSeq: number): string[] {
    const ids = (this.sql.prepare("SELECT id FROM items WHERE thread_id=? AND seq>=?").all(threadId, fromSeq) as any[]).map((r) => r.id as string);
    this.sql.prepare("DELETE FROM items WHERE thread_id=? AND seq>=?").run(threadId, fromSeq);
    return ids;
  }
  /** True if the main transcript still contains conversation messages. */
  transcriptHasMessages(projectKey: string, sessionId: string): boolean {
    const r: any = this.sql.prepare(
      "SELECT COUNT(*) AS n FROM transcripts WHERE project_key=? AND session_id=? AND subpath='' AND json_extract(json,'$.type') IN ('user','assistant')",
    ).get(projectKey, sessionId);
    return Number(r.n) > 0;
  }

  /** Drop transcript rows from the entry with `uuid` onward (all subpaths' main file only). */
  truncateTranscriptAt(projectKey: string, sessionId: string, uuid: string): number {
    const r: any = this.sql.prepare("SELECT ord FROM transcripts WHERE project_key=? AND session_id=? AND subpath='' AND uuid=?").get(projectKey, sessionId, uuid);
    if (!r) return 0;
    const res = this.sql.prepare("DELETE FROM transcripts WHERE project_key=? AND session_id=? AND subpath='' AND ord>=?").run(projectKey, sessionId, r.ord);
    return Number(res.changes);
  }
  /** User items still carrying a delivery flag — a restart has to clear both. */
  /** Every `!` command the items still record as running, on any thread. */
  runningShellItems(): ShellRunItem[] {
    return (this.sql.prepare(`SELECT json FROM items WHERE json_extract(json,'$.kind')='shell' AND json_extract(json,'$.status')='running'`).all() as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  flaggedUserItems(threadId: string, flag: "queued" | "folded"): TimelineItem[] {
    return (this.sql.prepare(`SELECT json FROM items WHERE thread_id=? AND json_extract(json,'$.kind')='user' AND json_extract(json,'$.${flag}')=1 ORDER BY seq`).all(threadId) as any[]).map((r) => JSON.parse(r.json));
  }

  // ---- turns (usage) ------------------------------------------------------
  /**
   * Record one finished turn. The figures are already per-turn deltas — the
   * SDK counters are cumulative and `claude.ts` differences them.
   *
   * A turn row outlives the thread that produced it: `thread.delete` and
   * `turn.revert` remove the conversation, but the tokens were still spent, so
   * a total for last month must not change when the user tidies up.
   */
  putTurn(t: TurnRecord) {
    this.sql.prepare(
      `INSERT OR REPLACE INTO turns(thread_id,turn_id,project_id,started_at,ended_at,state,model,
         input_tokens,output_tokens,cache_creation_input_tokens,cache_read_input_tokens,cost_usd,by_model)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      t.threadId, t.turnId, t.projectId, t.startedAt, t.endedAt, t.state, t.model,
      t.inputTokens, t.outputTokens, t.cacheCreationInputTokens, t.cacheReadInputTokens,
      t.estimatedCostUsd, JSON.stringify(t.byModel),
    );
  }

  listTurns(threadId: string): TurnRecord[] {
    return (this.sql.prepare(
      `SELECT thread_id AS threadId, turn_id AS turnId, project_id AS projectId,
              started_at AS startedAt, ended_at AS endedAt, state, model,
              input_tokens AS inputTokens, output_tokens AS outputTokens,
              cache_creation_input_tokens AS cacheCreationInputTokens,
              cache_read_input_tokens AS cacheReadInputTokens,
              cost_usd AS estimatedCostUsd, by_model AS byModel
       FROM turns WHERE thread_id = ? ORDER BY ended_at`,
    ).all(threadId) as any[]).map((r) => ({ ...r, byModel: JSON.parse(r.byModel) as ModelCounts[] }));
  }

  /** `ended_at >= since AND ended_at < until`, either bound optional. */
  private window(since?: string | null, until?: string | null): { where: string; args: string[] } {
    const parts: string[] = [];
    const args: string[] = [];
    if (since) { parts.push("ended_at >= ?"); args.push(since); }
    if (until) { parts.push("ended_at < ?"); args.push(until); }
    return { where: parts.length ? `WHERE ${parts.join(" AND ")}` : "", args };
  }

  usageTotals(since?: string | null, until?: string | null): UsageTotals {
    const { where, args } = this.window(since, until);
    const r: any = this.sql.prepare(
      `SELECT COUNT(*) AS turns,
              COALESCE(SUM(input_tokens),0) AS inputTokens,
              COALESCE(SUM(output_tokens),0) AS outputTokens,
              COALESCE(SUM(cache_creation_input_tokens),0) AS cacheCreationInputTokens,
              COALESCE(SUM(cache_read_input_tokens),0) AS cacheReadInputTokens,
              COALESCE(SUM(cost_usd),0) AS estimatedCostUsd
       FROM turns ${where}`,
    ).get(...args);
    return {
      turns: Number(r.turns),
      inputTokens: Number(r.inputTokens),
      outputTokens: Number(r.outputTokens),
      cacheCreationInputTokens: Number(r.cacheCreationInputTokens),
      cacheReadInputTokens: Number(r.cacheReadInputTokens),
      estimatedCostUsd: Number(r.estimatedCostUsd),
    };
  }

  /**
   * Totals per thread, per project, or per model. Grouping by machine is not
   * done here: one database holds one machine's turns, so `usageTotals` is
   * already that answer.
   *
   * A thread or project that has since been deleted keeps its row and loses
   * only its name, because the spend is still real.
   */
  usageGroups(groupBy: Exclude<UsageGroupBy, "machine">, since?: string | null, until?: string | null): UsageGroup[] {
    const { where, args } = this.window(since, until);
    const sums = `COUNT(*) AS turns,
       COALESCE(SUM(t.input_tokens),0) AS inputTokens,
       COALESCE(SUM(t.output_tokens),0) AS outputTokens,
       COALESCE(SUM(t.cache_creation_input_tokens),0) AS cacheCreationInputTokens,
       COALESCE(SUM(t.cache_read_input_tokens),0) AS cacheReadInputTokens,
       COALESCE(SUM(t.cost_usd),0) AS estimatedCostUsd`;
    // `by_model` is the authority for the model split: one turn may have run
    // on several models, so its row cannot be attributed to just one of them.
    const modelSums = `COUNT(DISTINCT t.thread_id || ':' || t.turn_id) AS turns,
       COALESCE(SUM(json_extract(e.value,'$.inputTokens')),0) AS inputTokens,
       COALESCE(SUM(json_extract(e.value,'$.outputTokens')),0) AS outputTokens,
       COALESCE(SUM(json_extract(e.value,'$.cacheCreationInputTokens')),0) AS cacheCreationInputTokens,
       COALESCE(SUM(json_extract(e.value,'$.cacheReadInputTokens')),0) AS cacheReadInputTokens,
       COALESCE(SUM(json_extract(e.value,'$.estimatedCostUsd')),0) AS estimatedCostUsd`;
    const sql =
      groupBy === "thread"
        ? `SELECT t.thread_id AS key, COALESCE(json_extract(th.json,'$.title'), '(deleted thread)') AS label, ${sums}
           FROM turns t LEFT JOIN threads th ON th.id = t.thread_id ${where.replace(/ended_at/g, "t.ended_at")}
           GROUP BY t.thread_id`
        : groupBy === "project"
        ? `SELECT t.project_id AS key, COALESCE(json_extract(p.json,'$.title'), '(deleted project)') AS label, ${sums}
           FROM turns t LEFT JOIN projects p ON p.id = t.project_id ${where.replace(/ended_at/g, "t.ended_at")}
           GROUP BY t.project_id`
        : `SELECT json_extract(e.value,'$.model') AS key, json_extract(e.value,'$.model') AS label, ${modelSums}
           FROM turns t, json_each(t.by_model) e ${where.replace(/ended_at/g, "t.ended_at")}
           GROUP BY json_extract(e.value,'$.model')`;
    return (this.sql.prepare(`${sql} ORDER BY estimatedCostUsd DESC, outputTokens DESC`).all(...args) as any[])
      .map((r) => ({
        key: String(r.key ?? ""),
        label: String(r.label ?? r.key ?? ""),
        turns: Number(r.turns),
        inputTokens: Number(r.inputTokens),
        outputTokens: Number(r.outputTokens),
        cacheCreationInputTokens: Number(r.cacheCreationInputTokens),
        cacheReadInputTokens: Number(r.cacheReadInputTokens),
        estimatedCostUsd: Number(r.estimatedCostUsd),
      }));
  }

  // ---- transcripts (SDK session store mirror) -----------------------------
  appendTranscript(projectKey: string, sessionId: string, subpath: string, entries: Record<string, unknown>[]) {
    const now = Date.now();
    const ins = this.sql.prepare(
      `INSERT OR IGNORE INTO transcripts(project_key,session_id,subpath,ord,uuid,json,mtime)
       VALUES(?,?,?,(SELECT COALESCE(MAX(ord),0)+1 FROM transcripts WHERE project_key=? AND session_id=? AND subpath=?),?,?,?)`,
    );
    this.transaction(() => {
      for (const e of entries) {
        ins.run(projectKey, sessionId, subpath, projectKey, sessionId, subpath,
          typeof e.uuid === "string" ? e.uuid : null, JSON.stringify(e), now);
      }
    });
  }
  loadTranscript(projectKey: string, sessionId: string, subpath: string): Record<string, unknown>[] | null {
    const rows = this.sql.prepare(
      "SELECT json FROM transcripts WHERE project_key=? AND session_id=? AND subpath=? ORDER BY ord",
    ).all(projectKey, sessionId, subpath) as any[];
    if (rows.length === 0) return null;
    return rows.map((r) => JSON.parse(r.json));
  }
  transcriptSubpaths(projectKey: string, sessionId: string): string[] {
    return (this.sql.prepare("SELECT DISTINCT subpath FROM transcripts WHERE project_key=? AND session_id=?").all(projectKey, sessionId) as { subpath: string }[]).map((r) => r.subpath);
  }
  listTranscriptSessions(projectKey: string): { sessionId: string; mtime: number }[] {
    return this.sql.prepare(
      "SELECT session_id AS sessionId, MAX(mtime) AS mtime FROM transcripts WHERE project_key=? AND subpath='' GROUP BY session_id",
    ).all(projectKey) as any[];
  }
  /** The session alone is not enough: two threads made from one copy have the same one. */
  deleteTranscript(projectKey: string, sessionId: string) {
    this.sql.prepare("DELETE FROM transcripts WHERE project_key=? AND session_id=?").run(projectKey, sessionId);
  }
}
