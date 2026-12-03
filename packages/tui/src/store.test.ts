import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TimelineItem } from "@covey/protocol";
import { Store, paneOf, type AppState, type ThreadView } from "./store.js";
import { CACHE_ITEMS, CACHE_VIEWS, type ViewCache } from "./viewCache.js";

/** A store with no machines and its own config directory, so nothing connects. */
function scratchStore(opts: { watchBuild?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "covey-store-"));
  const old = process.env.COVEY_CONFIG;
  process.env.COVEY_CONFIG = dir;
  try {
    const store = new Store([], { ...opts, buildPollMs: 5 });
    return { store, cleanup: () => { store.shutdown(); rmSync(dir, { recursive: true, force: true }); if (old === undefined) delete process.env.COVEY_CONFIG; else process.env.COVEY_CONFIG = old; } };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a rebuild while the client runs turns it stale", async (t) => {
  let newest = 1_000;
  const { store, cleanup } = scratchStore({ watchBuild: () => newest });
  t.after(cleanup);

  await settle(30);
  assert.equal(store.getState().clientStale, false, "nothing has been rebuilt yet");

  newest = 2_000;
  await settle(30);
  assert.equal(store.getState().clientStale, true,
    "somebody rebuilt while the client ran; the client keeps its code in memory and cannot feel it, so it has to be told");
  assert.match(store.getState().notice?.text ?? "", /newer build/,
    "and the reader is told once, in words, not only by a mark in the header");
});

test("a client with no build to watch never claims to be stale", async (t) => {
  const { store, cleanup } = scratchStore({ watchBuild: () => 0 });
  t.after(cleanup);
  await settle(30);
  assert.equal(store.getState().clientStale, false);
});

/** A client that answers a command the way the daemon does: silence or a refusal. */
class CommandClient {
  sent: unknown[] = [];
  constructor(private refusal: string | null = null) {}
  async command(cmd: unknown) {
    this.sent.push(cmd);
    if (this.refusal) throw new Error(this.refusal);
  }
  stop() {}
}

/** The store with one machine, answered by a client we control, and a thread open. */
function storeWithClient(store: Store, client: CommandClient) {
  (store as any).clients.set("ws://fake", client);
  store.state.selected = { machine: "ws://fake", threadId: "t" };
}

test("a rewind the daemon refuses never says it reverted", async (t) => {
  const { store, cleanup } = scratchStore();
  t.after(cleanup);
  // What `turn.revert` throws while the thread is busy (daemon engine.ts).
  const c = new CommandClient("interrupt the running turn first");
  storeWithClient(store, c);

  const ok = await store.revertTurn("t", "turn-1");
  // The notice first: it is what the reader sees, and a green "reverted" over
  // the red refusal tells them the opposite of what happened.
  assert.equal(store.getState().notice?.text, "interrupt the running turn first",
    "the refusal is the answer the reader gets, and nothing may paint over it");
  assert.equal(store.getState().notice?.tone, "error");
  assert.equal(ok, false);
});

test("a rewind that goes through says it reverted", async (t) => {
  const { store, cleanup } = scratchStore();
  t.after(cleanup);
  const c = new CommandClient();
  storeWithClient(store, c);

  assert.equal(await store.revertTurn("t", "turn-1"), true);
  assert.deepEqual(c.sent, [{ type: "turn.revert", threadId: "t", turnId: "turn-1" }]);
  assert.equal(store.getState().notice?.text, "reverted");
  assert.equal(store.getState().notice?.tone, "success");
});

// ---- the commands covey answers itself (#16) --------------------------------

test("/clear is run by the client and never sent to the agent", async (t) => {
  const { store, cleanup } = scratchStore();
  t.after(cleanup);
  const c = new CommandClient();
  storeWithClient(store, c);
  store.state.view = openThread("t");

  await store.sendTurn("/clear");

  assert.deepEqual(c.sent, [{ type: "thread.clear", threadId: "t" }],
    "no turn.send: the line is covey's own work, and an agent asked to /clear would answer in prose");
  assert.equal(store.getState().notice?.tone, "success");
});

test("an ordinary message that starts with a slash still goes to the agent", async (t) => {
  const { store, cleanup } = scratchStore();
  t.after(cleanup);
  const c = new CommandClient();
  storeWithClient(store, c);
  store.state.view = openThread("t");

  // `/compact` is the SDK's, and `/clear the deck` is prose: every covey
  // command takes no argument, so only the bare name is one.
  await store.sendTurn("/compact");
  await store.sendTurn("/clear the deck");

  assert.deepEqual(c.sent.map((x: any) => x.type), ["turn.send", "turn.send"]);
});

test("a clear the daemon refuses says so, and says nothing else", async (t) => {
  const { store, cleanup } = scratchStore();
  t.after(cleanup);
  const c = new CommandClient("interrupt the running turn first");
  storeWithClient(store, c);
  store.state.view = openThread("t");

  await store.sendTurn("/clear");

  assert.equal(store.getState().notice?.text, "interrupt the running turn first");
  assert.equal(store.getState().notice?.tone, "error");
});

test("thread.cleared empties the open thread and lets go of the scroll", async (t) => {
  const { store, cleanup } = scratchStore();
  t.after(cleanup);
  store.state.selected = { machine: "ws://fake", threadId: "t" };
  store.state.view = { ...openThread("t"), items: new Map([["i0", item("i0", "hello")]]), hasMore: true };
  store.state.scrollFromBottom = 40;
  store.state.scrollAnchor = { id: "i0", offset: 2 };

  (store as any).applyThread("ws://fake", "t", { seq: 9, kind: "thread.cleared" });

  assert.equal(store.getState().view?.items.size, 0);
  assert.equal(store.getState().view?.hasMore, false, "there is no older page behind an empty transcript");
  // The scroll is a count of lines from the bottom, which means nothing
  // against no lines: a kept count would leave the reader looking at nothing.
  assert.equal(store.getState().scrollFromBottom, 0);
  assert.equal(store.getState().scrollAnchor, null);
});

// ---- what the client keeps for every event it receives (issue #61) -----------

/**
 * A timeline item carries no delta channel by design: a streamed message
 * arrives again and again under the same id, with more text on it each time.
 * So the client sees one event per token and one item per message, and the two
 * numbers must not be confused. `item()` is the same message at the length it
 * has reached.
 */
const item = (id: string, text: string): TimelineItem => ({
  id, threadId: "t", turnId: "turn-1", seq: 1, kind: "assistant", text, streaming: true,
  model: "claude", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
});

/** A thread the reader has open, with nothing in it yet. */
const openThread = (threadId: string): ThreadView => ({
  machine: "ws://fake", threadId, thread: null, items: new Map(), loading: false, error: null,
  hasMore: false, loadingOlder: false, seq: 1, commands: null, dirs: new Map(),
});

test("a thousand events on one message leave one item behind", async (t) => {
  const { store, cleanup } = scratchStore();
  t.after(cleanup);
  store.state.selected = { machine: "ws://fake", threadId: "t" };
  store.state.view = openThread("t");

  let text = "";
  for (let n = 0; n < 1000; n++) {
    text += "token ";
    (store as any).applyThread("ws://fake", "t", { seq: n + 2, kind: "item.upserted", item: item("i0", text) });
  }

  assert.equal(store.getState().view?.items.size, 1,
    "the streamed message is one item that keeps being resent, so the view holds one of it. " +
    "Anything that appends instead of replacing by id grows once per event, which is what took " +
    "the client to 4.2 GB (issue #61)");
  const held = store.getState().view?.items.get("i0");
  assert.equal(held?.kind === "assistant" ? held.text : null, text,
    "and what it holds is the latest text, not the first");
});

/** A client that answers `select()` the way a daemon does, and remembers what it was asked. */
class WatchingClient {
  /** The thread this client has a subscription open on, or null. */
  open: string | null = null;
  constructor(private items: number) {}
  async watchThread(threadId: string, limit: number) {
    await this.unwatchThread();
    this.open = threadId;
    return {
      seq: 1, thread: null as any, hasMore: false, commands: null,
      items: Array.from({ length: Math.min(this.items, limit) }, (_, i) => item(`${threadId}-${i}`, "hello")),
    };
  }
  resumeThread(threadId: string) { this.open = threadId; }
  async unwatchThread() { this.open = null; }
  stop() {}
}

test("browsing a hundred threads leaves the cache and the subscription where they started", async (t) => {
  const { store, cleanup } = scratchStore();
  t.after(cleanup);
  const client = new WatchingClient(60);
  (store as any).clients.set("ws://fake", client);
  const cache = (store as any).viewCache as ViewCache;

  for (let n = 0; n < 100; n++) await store.select({ machine: "ws://fake", threadId: `t${n}` });

  assert.ok(cache.size <= CACHE_VIEWS,
    `the view cache holds ${cache.size} threads after a hundred were opened, and its cap is ${CACHE_VIEWS}`);
  assert.ok(cache.itemCount <= CACHE_ITEMS,
    `the view cache holds ${cache.itemCount} items, and its cap is ${CACHE_ITEMS}`);
  assert.equal(client.open, "t99", "one thread is open: the one the reader is on");

  await store.select(null);
  assert.equal(store.getState().view, null, "and closing the last one leaves no view behind");
});

/**
 * Neither test above proves the client does not leak. They pin two shapes a
 * leak takes — an item map that grows per event, and a cache that keeps every
 * thread the reader visited — and a leak anywhere else passes both. The leak
 * this file was written for was in neither place; it was in React, and
 * `render.leak.test.ts` is what watches for it.
 */

/**
 * One pane holds the place the transcript lives, and one function says which.
 *
 * `paneOf` exists because the shell panel's first draft let the painter, the
 * key handler and the mouse hit test each read their own ordering of the same
 * three fields, and they disagreed — see the note on the function.
 */
test("one answer says which pane is in the place the transcript lives", () => {
  const bare = { overlay: null, terminal: null, diffView: null } as unknown as Pick<AppState, "overlay" | "terminal" | "diffView">;
  const term = { ...bare, terminal: { open: true } } as typeof bare;
  const shut = { ...bare, terminal: { open: false } } as typeof bare;
  const diff = { ...bare, diffView: {} } as typeof bare;

  assert.equal(paneOf(bare, false), "transcript");
  assert.equal(paneOf(bare, true), "summary");
  assert.equal(paneOf(diff, false), "diff");
  assert.equal(paneOf(term, false), "terminal");
  // A shell whose panel is shut is still a shell running on the daemon, and it
  // is not the pane on screen.
  assert.equal(paneOf(shut, false), "transcript");
  assert.equal(paneOf({ ...diff, terminal: { open: false } } as typeof bare, false), "diff");

  // An overlay covers everything, and the shell comes above the diff because
  // the shell is the pane that takes typing. The toggles keep the two from
  // being set at once, so this order is braces rather than belt — but a reader
  // must never be shown one pane while another holds the keyboard.
  assert.equal(paneOf({ ...term, diffView: {} } as typeof bare, true), "terminal");
  assert.equal(paneOf({ ...term, diffView: {}, overlay: { kind: "help" } } as typeof bare, true), "overlay");
  assert.equal(paneOf({ ...diff, overlay: { kind: "help" } } as typeof bare, true), "overlay");
  // A summary row loses to both panes, as it always has.
  assert.equal(paneOf(diff, true), "diff");
});

test("a ! command's screen takes the pane when its program needs it, on its own thread only", () => {
  const shell = (panel: boolean, status = "running") => ({ id: "sh:1", kind: "shell", status, panel }) as unknown as TimelineItem;
  const view = (item: TimelineItem, threadId = "t1") => ({ machine: "pi", threadId, items: new Map([[item.id, item]]) }) as unknown as ThreadView;
  const run = (shown: boolean | null) => ({ machine: "pi", threadId: "t1", itemId: "sh:1", shown }) as unknown as AppState["run"];
  const bare = { overlay: null, terminal: null, diffView: null } as unknown as Pick<AppState, "overlay" | "terminal" | "diffView">;
  // The daemon says the program needs the panel: a password prompt, a screen.
  assert.equal(paneOf({ ...bare, run: run(null), view: view(shell(true)) }, false), "run");
  assert.equal(paneOf({ ...bare, run: run(null), view: view(shell(false)) }, false), "transcript");
  // The reader's own choice wins either way.
  assert.equal(paneOf({ ...bare, run: run(false), view: view(shell(true)) }, false), "transcript");
  assert.equal(paneOf({ ...bare, run: run(true), view: view(shell(false)) }, false), "run");
  // Over the shell, because a program waiting at a prompt cannot wait for the reader to find it.
  assert.equal(paneOf({ ...bare, terminal: { open: true }, run: run(null), view: view(shell(true)) } as never, false), "run");
  // Never on another thread, and never once the command has ended.
  assert.equal(paneOf({ ...bare, run: run(true), view: view(shell(true), "t2") }, false), "transcript");
  assert.equal(paneOf({ ...bare, run: run(true), view: view(shell(true, "done")) }, false), "transcript");
  // An overlay still covers it.
  assert.equal(paneOf({ ...bare, overlay: { kind: "help" }, run: run(true), view: view(shell(true)) } as never, false), "overlay");
});
