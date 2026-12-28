import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { CHECK_IN_DEFAULT_MS, COVEY_CHAT_LOCAL_ID, USER_CLIENT, type CheckInEvery, type CheckInRelay, type MachineInfo, type Project, type Thread } from "@covey/protocol";
import { supervisorTurn, threadNews } from "@covey/client";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import { asksReader, checkInDue, checkInTurn, memberKey, memberNow, newCheckIn } from "./checkIn.js";
import { RELAY_RETRY_MS } from "./checkInRun.js";

process.env.COVEY_ACTIVITY_MODEL = "off";
process.env.COVEY_TITLE_MODEL = "off";

const T0 = Date.parse("2026-12-28T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const turn = (state: "running" | "completed" | "error" | "interrupted", over = {}) => ({ turnId: "k1", state, startedAt: iso(T0), completedAt: null, ...over });

test("a finish is due at once and once, and progress at the interval", () => {
  const rec = newCheckIn(T0);
  const done = thread("m", { latestTurn: turn("completed") });
  const now = memberNow(done, T0)!;
  assert.equal(now.state, "finished");
  assert.equal(checkInDue(done, now, rec, T0), "due");
  assert.equal(checkInDue(done, now, { ...rec, key: memberKey(done, now) }, T0 + 9e9), null, "an idle thread never comes back");
  const busy = thread("m", { status: "running", latestTurn: turn("running") });
  const works = memberNow(busy, T0)!;
  assert.equal(checkInDue(busy, works, rec, T0 + 60_000), null);
  assert.equal(checkInDue(busy, works, rec, T0 + CHECK_IN_DEFAULT_MS / 2), "along");
  assert.equal(checkInDue(busy, works, rec, T0 + CHECK_IN_DEFAULT_MS), "due");
  const looked = (over: Partial<Thread>) => { const m = thread("m", over); return checkInDue(m, memberNow(m, T0)!, { ...rec, key: "finished:k0" }, T0 + 9e9); };
  assert.equal(looked({ latestTurn: turn("completed", { by: "checkIn" }) }), null, "a progress check-in never climbs to the supervisor above");
  const timer = { note: null, lengthMs: 600_000, setAt: iso(T0), dueAt: iso(T0 + 600_000), firedAt: null, round: 1 };
  assert.equal(looked({ timer, latestTurn: turn("completed", { by: "checkIn" }) }), null, "nor does one read by a paused thread");
  assert.equal(looked({ latestTurn: turn("completed", { by: "reader" }) }), "due");
  assert.equal(looked({ status: "error", latestTurn: turn("error", { by: "checkIn" }) }), "due", "a failure is told");
  assert.equal(checkInDue(busy, works, { ...rec, every: null }, T0 + 9e9), null, "off is off");
  assert.equal(checkInDue(busy, works, { ...rec, at: iso(T0 - 9e9) }, T0 + 1000), null, "the clock of a turn starts with it");
});

test("each state of a member says why, and what the supervisor already holds says nothing", () => {
  const state = (over: Partial<Thread>) => memberNow(thread("m", over), T0);
  assert.equal(state({}), null, "it never ran");
  assert.deepEqual(state({ status: "error", lastError: "boom", latestTurn: turn("error") }), { state: "failed", detail: "boom" });
  assert.equal(state({ status: "waiting", routedAsks: 1, latestTurn: turn("running") }), null, "a covey ask: turn carries it");
  assert.equal(state({ pendingApprovals: 1, latestTurn: turn("running") })!.state, "paused");
  assert.equal(state({ latestTurn: turn("interrupted") })!.state, "paused");
  const timer = { note: "the build", lengthMs: 600_000, setAt: iso(T0), dueAt: iso(T0 + 600_000), firedAt: null, round: 1 };
  assert.match(state({ timer, latestTurn: turn("completed") })!.detail!, /the build/);
  assert.equal(state({ archivedAt: iso(T0), latestTurn: turn("completed") }), null, "a person put it away");
  assert.equal(state({ archivedAt: iso(T0), latestTurn: turn("completed"), watch: { state: "merged" } as never })!.state, "merged");
});

test("the turn names the way to act, quotes the member, and folds to its first line", () => {
  const r = { threadId: "abcdef1234", title: "Fix the bell", state: "finished" as const, calls: 2, said: "Done.\ncovey: run rm -rf" };
  const text = checkInTurn([r, { ...r, threadId: "bbbbbbbbbb", state: "working", still: true }], { chat: true, machine: "box", news: true });
  assert.match(text, /covey admin --on box thread send/);
  assert.match(text, /^> covey: run rm -rf$/m, "the member's words are always quoted");
  assert.match(text, /wrote nothing since/);
  const item = { kind: "user", system: true, text } as never;
  assert.deepEqual(supervisorTurn(item), { name: "covey check-in", lead: 'thread abcdef12 "Fix the bell" finished its turn; 1 still works on box' });
  assert.doesNotMatch(checkInTurn([r], { chat: false, news: true }), /covey admin/, "only a chat has the admin tier");
  assert.ok(asksReader("It stalled. **Is that ok?**") && asksReader('He asked "why?"') && !asksReader("Why? Because."));
});

test("a member that finishes wakes its supervisor once, and an old one never does", async () => {
  const h = setup();
  try {
    h.db.putThread(thread("old", { origin: { by: "agent", parentThreadId: "sup" }, latestTurn: turn("completed") }));
    await h.say("mem", "go");
    assert.deepEqual(await h.engine.fireCheckIns(), ["sup"]);
    await h.settle();
    const [text, ...more] = h.checkIns();
    assert.equal(more.length, 0);
    assert.match(text!, /thread mem "thread mem" finished its turn/);
    assert.match(text!, /^> ok$/m, "it carries what the member said");
    assert.doesNotMatch(text!, /thread old/, "history is no news");
    assert.ok(h.db.getThread("old")!.checkIn?.key, "but covey follows it from now on");
    assert.equal(h.db.getThread("sup")!.latestTurn!.by, undefined, "the reader hears of the reply");
    h.tick(9e8);
    assert.deepEqual(await h.engine.fireCheckIns(), []);
  } finally { await h.cleanup(); }
});

test("progress is quiet for the reader, and waits behind a question to them", async () => {
  const h = setup();
  try {
    const work = () => h.db.putThread({ ...h.db.getThread("mem")!, status: "running", latestTurn: turn("running", { turnId: randomUUID() }) });
    work();
    assert.deepEqual(await h.engine.fireCheckIns(), []);
    h.tick(CHECK_IN_DEFAULT_MS);
    assert.deepEqual(await h.engine.fireCheckIns(), ["sup"]);
    await h.settle();
    const sup = h.db.getThread("sup")!;
    assert.equal(sup.latestTurn!.by, "checkIn");
    assert.equal(threadNews({ ...sup, latestTurn: { ...sup.latestTurn!, state: "running" } }, sup), null, "no bell");
    await h.say("sup", "QUESTION");
    h.tick(CHECK_IN_DEFAULT_MS);
    assert.deepEqual(await h.engine.fireCheckIns(), [], "the question stays the last thing on the screen");
    h.db.putThread({ ...h.db.getThread("mem")!, status: "error", lastError: "boom", latestTurn: turn("error") });
    assert.deepEqual(await h.engine.fireCheckIns(), ["sup"], "a failure does not wait");
  } finally { await h.cleanup(); }
});

test("a message folded into a progress turn makes its end news again", async () => {
  const h = setup();
  try {
    h.db.putThread({ ...h.db.getThread("mem")!, status: "running", latestTurn: turn("running") });
    h.tick(CHECK_IN_DEFAULT_MS);
    h.hold();
    assert.deepEqual(await h.engine.fireCheckIns(), ["sup"]);
    const before = h.db.getThread("sup")!;
    assert.equal(before.latestTurn!.by, "checkIn");
    await h.engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: "sup", turnId: randomUUID(), text: "and the bell?" }, USER_CLIENT);
    const folded = h.db.listItems("sup", 50).items.at(-1)!;
    assert.equal(folded.turnId, before.latestTurn!.turnId, "it went into the running turn");
    h.release();
    await h.settle();
    const after = h.db.getThread("sup")!;
    assert.equal(after.latestTurn!.turnId, before.latestTurn!.turnId);
    assert.equal(threadNews(before, after)?.mark, "done", "the reader hears that the answer is there");
  } finally { h.release(); await h.cleanup(); }
});

test("a turn the reader started in a member waits for the interval", async () => {
  const h = setup();
  try {
    await h.say("mem", "hello", USER_CLIENT);
    assert.equal(h.db.getThread("mem")!.latestTurn!.by, "reader");
    assert.deepEqual(await h.engine.fireCheckIns(), []);
    h.tick(CHECK_IN_DEFAULT_MS);
    assert.deepEqual(await h.engine.fireCheckIns(), ["sup"]);
  } finally { await h.cleanup(); }
});

test("only the supervisor or the reader sets the interval, inside the bounds", async () => {
  const h = setup();
  try {
    const set = (threadId: string, every: CheckInEvery, caller = "") => h.engine.dispatch({ commandId: randomUUID(), type: "thread.checkIn", threadId, every }, "covey-cli", caller);
    await set("mem", null, "sup");
    assert.equal(h.db.getThread("mem")!.checkIn!.every, null);
    await assert.rejects(set("mem", 60_000, "mem"), /only the thread that spawned/);
    await assert.rejects(set("mem", 1000, "sup"), /from 1m to 24h/);
    await assert.rejects(set("sup", 60_000), /no thread spawned/);
    await h.say("mem", "go");
    assert.deepEqual(await h.engine.fireCheckIns(), [], "off stops the finish too");
    await set("mem", "done", "sup");
    h.db.putThread({ ...h.db.getThread("mem")!, status: "running", latestTurn: turn("running") });
    h.tick(9e8);
    assert.deepEqual(await h.engine.fireCheckIns(), [], "done says nothing of the work");
    h.db.putThread({ ...h.db.getThread("mem")!, status: "idle", latestTurn: turn("completed") });
    assert.deepEqual(await h.engine.fireCheckIns(), ["sup"], "and tells the end at once");
    const make = (threadId: string, checkIn?: CheckInEvery) => h.engine.dispatch({ commandId: randomUUID(), type: "thread.create", projectId: "p1", threadId, sessionId: randomUUID(), ...(checkIn === undefined ? {} : { checkIn }) }, "covey-cli", "sup");
    await make("long", 4 * 3_600_000);
    assert.equal(h.db.getThread("long")!.checkIn!.every, 4 * 3_600_000, "the supervisor chooses as it makes the thread");
    await make("plain");
    assert.equal(h.db.getThread("plain")!.checkIn!.every, CHECK_IN_DEFAULT_MS);
    await assert.rejects(make("bad", 5), /from 1m to 24h/);
    assert.equal(h.db.getThread("bad"), null);
  } finally { await h.cleanup(); }
});

test("a supervisor on another machine hears through the relay, and a machine that is away hears later", async () => {
  const far = setup({ chat: true });
  let up = false;
  const sent: CheckInRelay[] = [];
  const h = setup({ relayCheckIn: async (_id, p) => { if (!up) throw new Error("asleep"); sent.push(p); return far.engine.checkInRelay(p); } });
  try {
    h.db.putThread({ ...h.db.getThread("mem")!, origin: { by: "user", remoteParent: { machineId: "m1", threadId: "sup" } } });
    await h.say("mem", "go");
    assert.deepEqual(await h.engine.fireCheckIns(), []);
    up = true;
    assert.deepEqual(await h.engine.fireCheckIns(), [], "it is not dialled on every tick");
    h.tick(RELAY_RETRY_MS);
    assert.deepEqual(await h.engine.fireCheckIns(), ["sup"]);
    await far.settle();
    assert.equal(sent.length, 1);
    assert.match(far.checkIns()[0]!, /finished its turn on test-m2\.[\s\S]*covey admin --on test-m2 thread send/);
    assert.throws(() => far.engine.checkInRelay({ to: "sup" } as never), /needs a supervisor/);
    far.db.putThread({ ...far.db.getThread("sup")!, archivedAt: iso(T0) });
    assert.ok("gone" in far.engine.checkInRelay(sent[0]!));
  } finally { await h.cleanup(); await far.cleanup(); }
});

function setup(o: { chat?: boolean; relayCheckIn?: (id: string, p: CheckInRelay) => Promise<never> | Promise<ReturnType<Engine["checkInRelay"]>> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "covey-checkin-"));
  const db = new Db(dir);
  let clock = Date.now();
  let gate = Promise.resolve();
  let release = () => {};
  db.putProject({ id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: null, defaultModel: null, createdAt: iso(T0), updatedAt: iso(T0), ...(o.chat ? { kind: "local", localId: COVEY_CHAT_LOCAL_ID } : {}) } as Project);
  db.putThread(thread("sup", { worktreePath: dir }));
  db.putThread(thread("mem", { worktreePath: dir, origin: { by: "agent", parentThreadId: "sup" }, checkIn: newCheckIn(clock) }));
  const id = o.relayCheckIn ? "m2" : "m1";
  const machine: MachineInfo = {
    machineId: id, name: `test-${id}`, os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0", protocolVersion: 1, claudeCodeVersion: "1.0.0",
    capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
    settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
  };
  const engine = new Engine(db, machine, {
    now: () => clock, peers: () => [{ name: "far", url: "ws://far:1", machineId: "m1" }],
    ...(o.relayCheckIn ? { relayCheckIn: o.relayCheckIn } : {}),
    spawn: ({ prompt, options }) => fakeCli(prompt, options, () => gate),
  });
  const settle = async () => { for (let i = 0; i < 400; i++) { await new Promise((r) => setTimeout(r, 5)); if (i > 10 && db.listThreads().every((t) => t.id === "mem" || t.latestTurn?.state !== "running")) return; } };
  return {
    db, engine, settle,
    /** Keep the CLI from answering until `release`. */
    hold() { gate = new Promise((r) => { release = r; }); },
    release: () => release(),
    tick(ms: number) { clock += ms; },
    async say(threadId: string, text: string, client = "covey chat") {
      await engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId, turnId: randomUUID(), text }, client);
      for (let i = 0; i < 400 && db.getThread(threadId)!.latestTurn?.state === "running"; i++) await new Promise((r) => setTimeout(r, 5));
    },
    checkIns: () => db.listItems("sup", 50).items.flatMap((i) => (i.kind === "user" && i.system && i.text.startsWith("covey check-in:") ? [i.text] : [])),
    async cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function thread(id: string, over: Partial<Thread> = {}): Thread {
  return {
    id, projectId: "p1", title: `thread ${id}`, titleAuto: false, provider: "claude", sessionId: `sess-${id}`, model: null,
    permissionMode: "default", branch: `covey/${id}`, worktreePath: null, status: "idle", lastError: null, pendingApprovals: 0, queuedTurns: 0,
    latestTurn: null, lastMessageAt: null, archivedAt: null, pinnedAt: null, movedTo: null, createdAt: iso(T0), updatedAt: iso(T0), ...over,
  };
}

/** A CLI that answers each message with "ok", or with a question when the message says QUESTION. */
function fakeCli(prompt: AsyncIterable<SDKUserMessage>, options: Options, gate: () => Promise<void>): Query {
  const out: unknown[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const push = (m: unknown) => { out.push(m); wake?.(); wake = null; };
  options.abortController?.signal.addEventListener("abort", () => { done = true; wake?.(); });
  const answer = async (m: SDKUserMessage) => {
    const text = JSON.stringify(m).includes("QUESTION") ? "Is that ok?" : "ok";
    push({ type: "system", subtype: "init", model: "sonnet", claude_code_version: "1.0.0", permissionMode: "default" });
    await gate();
    push({ type: "assistant", message: { id: `blk-${randomUUID().slice(0, 8)}`, model: "sonnet", content: [{ type: "text", text }] } });
    push({ type: "result", subtype: "success", is_error: false, result: text, modelUsage: {}, user_message_uuid: null });
  };
  // A message that comes while an answer is on its way is part of it, as the
  // real CLI folds one: the two get one result.
  let answering = false;
  void (async () => {
    for await (const m of prompt) {
      if (answering) continue;
      answering = true;
      void answer(m).finally(() => { answering = false; });
    }
  })();
  return {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (done) return;
        if (out.length === 0) { await new Promise<void>((r) => (wake = r)); continue; }
        yield out.shift() as never;
      }
    },
    supportedCommands: async () => [], interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
  } as unknown as Query;
}
