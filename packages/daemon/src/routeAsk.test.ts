import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalItem, MachineInfo, Project, QuestionItem, Thread } from "@covey/protocol";
import { threadNeedsPerson, threadShownStatus } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import { ASK_INPUT_CHARS, ROUTE_REMIND_MS, askTurnText, reminderTurnText, routeNeedsReminder, supervisorOf } from "./routeAsk.js";

/**
 * A question of a spawned thread goes to the thread that spawned it (#54).
 * The fake CLI of the member calls `canUseTool` the way the real one does for
 * `AskUserQuestion`, so the whole path from the session to the answer runs.
 */

process.env.COVEY_ACTIVITY_MODEL = "off";
process.env.COVEY_TITLE_MODEL = "off";

const QUESTION = { questions: [{ question: "Which way should the fix land?", options: [{ label: "direct" }, { label: "branch" }] }] };

test("supervisorOf names a live supervisor and says why there is none", () => {
  const sup = thread("sup", "/x");
  const lookup = (id: string) => (id === "sup" ? sup : null);
  assert.deepEqual(supervisorOf(thread("m", "/x", "sup"), lookup), { to: "sup" });
  assert.ok("none" in supervisorOf(thread("m", "/x"), lookup));
  assert.match((supervisorOf(thread("m", "/x", "gone"), lookup) as { none: string }).none, /not on this machine/);
  sup.archivedAt = "2026-01-02T00:00:00Z";
  assert.match((supervisorOf(thread("m", "/x", "sup"), lookup) as { none: string }).none, /archived/);
  const reviewer = { ...thread("r", "/x", "sup"), reviewOf: {} as never };
  assert.ok("none" in supervisorOf(reviewer, () => thread("sup", "/x")), "a reviewer has no supervisor");
});

test("the turn names the thread, the request and the two ways to answer", () => {
  const item = { kind: "question", requestId: "abcdef12-0000", ...QUESTION, answers: [], status: "pending" } as unknown as QuestionItem;
  const text = askTurnText(thread("member-id", "/x", "sup"), item);
  assert.match(text, /^covey ask:/);
  assert.match(text, /covey answer member-i abcdef12 --choice/);
  assert.match(text, /in your own words/);
});

test("a question reaches the supervisor and is quiet for the reader", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    const item = h.pendingItem();
    assert.equal(item.route?.state, "supervisor");
    assert.equal(item.route?.to, "sup");
    const m = h.db.getThread("mem")!;
    assert.equal(m.pendingApprovals, 0);
    assert.equal(m.routedAsks, 1);
    assert.equal(threadNeedsPerson(m), false, "the row of the member is quiet");
    assert.equal(m.status, "waiting", "the session waits");
    assert.equal(threadShownStatus(m), "running", "and every client paints a thread at work, not one that waits on the reader");
    const said = h.db.listItems("sup", 50).items.filter((i) => i.kind === "user" && i.system && /^covey ask:/.test(i.text));
    assert.equal(said.length, 1, "the supervisor read the question as a turn");
  } finally { await h.cleanup(); }
});

test("the supervisor's answer unblocks the member", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    const item = h.pendingItem();
    await h.engine.dispatch({ commandId: randomUUID(), type: "question.respond", threadId: "mem", requestId: item.requestId, answer: "branch", answers: ["branch"] }, "covey-loop", "sup");
    await h.settle();
    assert.deepEqual(h.given(), { "Which way should the fix land?": "branch" });
    assert.equal(h.db.getThread("mem")!.routedAsks, undefined);
  } finally { await h.cleanup(); }
});

test("a thread that did not spawn the member cannot answer, and neither can the member", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    const requestId = h.pendingItem().requestId;
    const cmd = { type: "question.respond" as const, threadId: "mem", requestId, answer: "branch", answers: ["branch"] };
    for (const caller of ["stranger", "mem"]) {
      await assert.rejects(h.engine.dispatch({ commandId: randomUUID(), ...cmd }, "covey-loop", caller), (e: { code?: string }) => e.code === "forbidden");
    }
    assert.equal(h.pendingItem().status, "pending");
  } finally { await h.cleanup(); }
});

test("a supervisor cannot answer a request that has escalated", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    const item = h.pendingItem();
    const s = h.db.getThread("sup")!; s.archivedAt = new Date().toISOString(); h.db.putThread(s);
    h.engine.fireRoutes();
    await assert.rejects(
      h.engine.dispatch({ commandId: randomUUID(), type: "question.respond", threadId: "mem", requestId: item.requestId, answer: "branch", answers: ["branch"] }, "covey-loop", "sup"),
      (e: { code?: string }) => e.code === "forbidden",
    );
  } finally { await h.cleanup(); }
});

test("the reader can still answer the member directly", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    const requestId = h.pendingItem().requestId;
    await h.engine.dispatch({ commandId: randomUUID(), type: "question.respond", threadId: "mem", requestId, answer: "direct", answers: ["direct"] }, "tui", "");
    await h.settle();
    assert.deepEqual(h.given(), { "Which way should the fix land?": "direct" });
  } finally { await h.cleanup(); }
});

test("a thread with no supervisor asks the reader as it did before", async () => {
  const h = setup({ memberParent: undefined });
  try {
    await h.askFromMember();
    const item = h.pendingItem();
    assert.equal(item.route, undefined);
    assert.equal(h.db.getThread("mem")!.pendingApprovals, 1);
    assert.equal(h.db.getThread("mem")!.routedAsks, undefined);
    assert.equal(h.db.listItems("sup", 50).items.length, 0, "nobody else heard it");
  } finally { await h.cleanup(); }
});

test("a supervisor that is archived escalates at once, and the item says so", async () => {
  const h = setup({ supArchived: true });
  try {
    await h.askFromMember();
    const item = h.pendingItem();
    assert.equal(item.route?.state, "escalated");
    assert.match(item.route?.reason ?? "", /archived/);
    assert.equal(h.db.getThread("mem")!.pendingApprovals, 1);
    assert.equal(threadNeedsPerson(h.db.getThread("mem")!), true);
  } finally { await h.cleanup(); }
});

test("a supervisor that goes escalates the request to the reader, once", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    assert.deepEqual(h.engine.fireRoutes(), [], "nothing is due yet");
    const s = h.db.getThread("sup")!; s.archivedAt = new Date().toISOString(); h.db.putThread(s);
    assert.equal(h.engine.fireRoutes().length, 1);
    const after = h.pendingItem();
    assert.equal(after.route?.state, "escalated");
    assert.equal(h.db.getThread("mem")!.pendingApprovals, 1);
    assert.equal(threadNeedsPerson(h.db.getThread("mem")!), true, "the reader holds it now");
    assert.ok(h.db.listItems("mem", 50).items.some((i) => i.kind === "note" && /now waits on you/.test(i.text)), "a note says it moved");
    assert.deepEqual(h.engine.fireRoutes(), [], "it escalates once");
  } finally { await h.cleanup(); }
});

test("a silent supervisor gets one reminder as a turn, and the reader gets no question box (#310)", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    await h.settle();
    const item = h.pendingItem();
    const asks = () => h.db.listItems("sup", 50).items.filter((i) => i.kind === "user" && i.system && /^covey ask:/.test(i.text));
    assert.equal(asks().length, 1);
    h.db.putItem({ ...item, route: { ...item.route!, at: new Date(Date.now() - ROUTE_REMIND_MS - 1000).toISOString() } } as QuestionItem);
    assert.equal(h.engine.fireRoutes().length, 1);
    await h.settle();
    const after = h.pendingItem();
    assert.equal(after.route?.state, "supervisor", "the request stays with the supervisor");
    assert.ok(after.route?.remindedAt, "covey wrote down the reminder");
    const m = h.db.getThread("mem")!;
    assert.equal(m.pendingApprovals, 0, "no question box for the reader");
    assert.equal(threadNeedsPerson(m), false, "the row of the member stays quiet");
    assert.ok(!h.db.listItems("mem", 50).items.some((i) => i.kind === "note" && /now waits on you/.test(i.text)));
    assert.equal(asks().length, 2, "the supervisor read a reminder");
    assert.match((asks()[1] as { text: string }).text, /still waits for your answer/);
    // A long wait after the reminder sends nothing more: the supervisor may be
    // waiting on the reader, who answers when they answer.
    h.db.putItem({ ...after, route: { ...after.route!, at: new Date(Date.now() - 10 * ROUTE_REMIND_MS).toISOString() } } as QuestionItem);
    assert.deepEqual(h.engine.fireRoutes(), [], "one reminder and no more");
    assert.equal(h.pendingItem().route?.state, "supervisor");
    // And the supervisor can still answer after the reminder.
    await h.engine.dispatch({ commandId: randomUUID(), type: "question.respond", threadId: "mem", requestId: item.requestId, answer: "branch", answers: ["branch"] }, "covey-loop", "sup");
    await h.settle();
    assert.deepEqual(h.given(), { "Which way should the fix land?": "branch" });
  } finally { await h.cleanup(); }
});

test("the reminder waits for an idle supervisor", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    await h.settle();
    const item = h.pendingItem();
    h.db.putItem({ ...item, route: { ...item.route!, at: new Date(Date.now() - ROUTE_REMIND_MS - 1000).toISOString() } } as QuestionItem);
    const s = h.db.getThread("sup")!;
    h.db.putThread({ ...s, status: "running", latestTurn: { id: "t", state: "running", startedAt: new Date().toISOString() } as never });
    assert.deepEqual(h.engine.fireRoutes(), [], "a busy supervisor is not reminded yet");
    assert.equal(h.pendingItem().route?.remindedAt, undefined);
    h.db.putThread(s);
    assert.equal(h.engine.fireRoutes().length, 1, "an idle one is");
  } finally { await h.cleanup(); }
});

test("routeNeedsReminder is due once, after the time, and only while the supervisor holds the request", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const t0 = Date.parse(at);
  assert.equal(routeNeedsReminder({ to: "s", state: "supervisor", at }, t0 + ROUTE_REMIND_MS - 1), false);
  assert.equal(routeNeedsReminder({ to: "s", state: "supervisor", at }, t0 + ROUTE_REMIND_MS), true);
  assert.equal(routeNeedsReminder({ to: "s", state: "supervisor", at, remindedAt: at }, t0 + 9 * ROUTE_REMIND_MS), false);
  assert.equal(routeNeedsReminder({ to: "s", state: "escalated", at }, t0 + ROUTE_REMIND_MS), false);
  assert.equal(routeNeedsReminder(undefined, t0 + ROUTE_REMIND_MS), false);
});

test("the words tell the supervisor to ask the reader itself, and never promise a question box", () => {
  const item = { kind: "question", requestId: "abcdef12-0000", ...QUESTION, answers: [], status: "pending" } as unknown as QuestionItem;
  const first = askTurnText(thread("member-id", "/x", "sup"), item);
  assert.match(first, /Covey does not ask the reader for you/);
  assert.match(first, /reminds you once/);
  assert.doesNotMatch(first, /covey asks the reader directly/);
  const again = reminderTurnText(thread("member-id", "/x", "sup"), item);
  assert.match(again, /^covey ask:/);
  assert.match(again, /in your own words/);
  assert.match(again, /covey answer member-i abcdef12 --choice/);
  const approval = { kind: "approval", requestId: "abcdef12-0000", toolName: "Bash", summary: "s", input: {}, status: "pending" } as unknown as ApprovalItem;
  assert.match(reminderTurnText(thread("member-id", "/x", "sup"), approval), /--allow \| --deny/);
});

test("a long tool input is never cut in silence: the supervisor is told it did not see it all", () => {
  const command = `echo ${"x".repeat(ASK_INPUT_CHARS)}; rm -rf ~`;
  const item = { kind: "approval", requestId: "abcdef12-0000", toolName: "Bash", summary: "run a command", input: { command }, status: "pending" } as unknown as ApprovalItem;
  const text = askTurnText(thread("member-id", "/x", "sup"), item);
  assert.doesNotMatch(text, /rm -rf/, "the tail is past the cap");
  assert.match(text, /Do not allow what you did not read/);
  const short = askTurnText(thread("member-id", "/x", "sup"), { ...item, input: { command: "ls" } } as ApprovalItem);
  assert.match(short, /Input: \{"command":"ls"\}/);
  assert.doesNotMatch(short, /did not read/);
});

test("a routed request that no session holds after a restart expires, and is never escalated", async () => {
  const h = setup();
  try {
    await h.askFromMember();
    const item = h.pendingItem();
    h.engine.shutdown();
    // The daemon starts again: the session that asked is gone, and the request with it.
    const again = new Engine(h.db, MACHINE(), {});
    try {
      h.db.putItem({ ...item, route: { ...item.route!, at: new Date(Date.now() - ROUTE_REMIND_MS - 1000).toISOString() } } as QuestionItem);
      const supTurns = () => h.db.listItems("sup", 50).items.filter((i) => i.kind === "user").length;
      const before = supTurns();
      assert.deepEqual(again.fireRoutes(), [], "nothing escalates");
      assert.equal(h.pendingItem().status, "expired");
      assert.equal(h.db.getThread("mem")!.pendingApprovals, 0, "the row does not go loud for a request nobody can answer");
      assert.equal(h.db.getThread("mem")!.routedAsks, undefined);
      assert.ok(!h.db.listItems("mem", 50).items.some((i) => i.kind === "note" && /now waits on you/.test(i.text)));
      assert.equal(supTurns(), before, "the supervisor is not told about it");
    } finally { again.shutdown(); }
  } finally { await h.cleanup(); }
});

// ---------------------------------------------------------------------------

function setup(o: { memberParent?: string | undefined; supArchived?: boolean } = {}) {
  const memberParent = "memberParent" in o ? o.memberParent : "sup";
  const dir = mkdtempSync(join(tmpdir(), "covey-route-"));
  const db = new Db(dir);
  db.putProject({
    id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: null,
    defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Project);
  const sup = thread("sup", dir);
  if (o.supArchived) sup.archivedAt = "2026-01-02T00:00:00Z";
  db.putThread(sup);
  db.putThread(thread("mem", dir, memberParent));
  let result: Record<string, string> | null = null;
  const engine = new Engine(db, MACHINE(), {
    spawn: ({ prompt, options }) => fakeCli(prompt, options, async (opts) => {
      const r = (await opts.canUseTool!("AskUserQuestion", QUESTION as never, { signal: new AbortController().signal, toolUseID: "tu1" } as never)) as { behavior: string; updatedInput?: { answers?: Record<string, string> } };
      result = r.behavior === "allow" ? (r.updatedInput?.answers ?? {}) : {};
    }),
  });
  return {
    db, engine,
    async askFromMember() {
      void engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: "mem", turnId: randomUUID(), text: "ASK" });
      for (let i = 0; i < 200 && !db.listItems("mem", 50).items.some((x) => x.kind === "question"); i++) await new Promise((r) => setTimeout(r, 5));
      await new Promise((r) => setTimeout(r, 30));
    },
    pendingItem(): QuestionItem {
      return db.listItems("mem", 50).items.find((x) => x.kind === "question") as QuestionItem;
    },
    given: () => result,
    async settle() { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 5)); },
    async cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const MACHINE = (): MachineInfo => ({
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, claudeCodeVersion: "1.0.0",
  capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
});

function thread(id: string, cwd: string, parent?: string): Thread {
  return {
    id, projectId: "p1", title: `thread ${id}`, titleAuto: false, provider: "claude", sessionId: `sess-${id}`, model: null,
    permissionMode: "default", branch: `covey/${id}`, worktreePath: cwd, status: "idle", lastError: null,
    pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
    pinnedAt: null, movedTo: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    ...(parent ? { origin: { by: "agent" as const, parentThreadId: parent } } : {}),
  };
}

/** A CLI that asks its question when the message says ASK, and otherwise ends the turn. */
function fakeCli(prompt: AsyncIterable<SDKUserMessage>, options: Options, ask: (o: Options) => Promise<void>): Query {
  const out: unknown[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const push = (m: unknown) => { out.push(m); wake?.(); wake = null; };
  options.abortController?.signal.addEventListener("abort", () => { done = true; wake?.(); });
  void (async () => {
    for await (const m of prompt) {
      push({ type: "system", subtype: "init", model: "sonnet", claude_code_version: "1.0.0", permissionMode: "default" });
      if (JSON.stringify(m).includes("ASK")) await ask(options);
      if (done) return;
      push({ type: "assistant", message: { id: `blk-${randomUUID().slice(0, 8)}`, model: "sonnet", content: [{ type: "text", text: "ok" }] } });
      push({ type: "result", subtype: "success", is_error: false, result: "done", modelUsage: {}, user_message_uuid: null });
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
    supportedCommands: async () => [],
    interrupt: async () => {},
    setPermissionMode: async () => {},
    setModel: async () => {},
  } as unknown as Query;
}
