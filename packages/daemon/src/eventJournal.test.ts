/**
 * The journal of events and the rule table (#251, step 3), through a whole
 * engine. The hard rule of the step is that nothing changes for the reader, so
 * every case here runs an act that happened before this step — a turn, a note,
 * an archive, a review, a merge — and shows two things: that it happened as it
 * always did, and that the journal says which event and which rule did it.
 * `watch.test.ts` holds the same acts with no word about the journal, and it
 * passes unchanged: that is the other half of the proof.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, truncateSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";
import { fakeHost, pr } from "./integrate/testHost.js";
import { POLL_MAX_MS, WATCH_MAX_MS, pollDelayMs } from "./integrate/news.js";
import { signComment } from "./integrate/sign.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

const FAILED = [{ name: "test", workflowName: "ci", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/run/1" }];
const GREEN = [{ name: "test", workflowName: "ci", status: "COMPLETED", conclusion: "SUCCESS" }];

function thread(id: string): Thread {
  return {
    id, projectId: "p1", title: id, provider: "claude", sessionId: `sess-${id}`, model: null,
    permissionMode: "default", branch: `covey/${id}`, worktreePath: null, status: "idle", lastError: null,
    pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
    pinnedAt: null, movedTo: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-watch-"));
  const db = new Db(dir);
  db.putProject({
    id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: "github.com/o/r",
    defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Project);
  let clock = Date.parse("2026-09-21T10:00:00Z");
  const cli = fakeCli();
  const host = fakeHost({
    canCreate: true,
    canMerge: true,
    canAttach: true,
    canComment: true,
    prs: {},
    issues: {
      94: { number: 94, title: "Let a thread take an issue", url: "https://github.com/o/r/issues/94", state: "OPEN" },
      38: { number: 38, title: "Release a session after an idle hour", url: "https://github.com/o/r/issues/38", state: "OPEN" },
    },
  });
  const make = (database: Db) => new Engine(database, { ...MACHINE }, { now: () => clock, spawn: autoReply(cli), forge: () => host });
  const engines: Engine[] = [];
  let engine = make(db);
  engines.push(engine);
  const s = {
    db, dir, host, cli,
    /** Keep the next turns running until `release`. */
    hold() { cli.held = true; },
    async release() { cli.held = false; cli.release(); cli.release = () => {}; await settle(); },
    get engine() { return engine; },
    /** Move the clock on, in milliseconds. */
    advance: (ms: number) => { clock += ms; },
    newThread(id: string, over: Partial<Thread> = {}) { db.putThread({ ...thread(id), ...over }); return id; },
    async command(cmd: Record<string, unknown>) {
      return engine.dispatch({ commandId: randomUUID(), ...cmd } as never);
    },
    /**
     * Open a pull request with *no* automated review unless the case asks for
     * one. Every case below is about the watch, and a reviewer of its own would
     * put a second thread, a second worktree and a merge gate into a test that
     * is not about any of them. `reviewLoop.test.ts` is where the review is the
     * subject, and it passes `reviews`.
     */
    async open(threadId: string, over: Record<string, unknown> = {}) {
      return engine.openPullRequest({ threadId, title: "Take issue 94", body: "The change.", reviews: 0, ...over });
    },
    /** One poll, with the clock moved past the longest back-off first. */
    async poll() {
      clock += POLL_MAX_MS;
      const polled = await engine.pollWatches();
      await settle();
      return polled;
    },
    thread(id: string): Thread { return db.getThread(id)!; },
    /** What the watch sent to the agent, in order. */
    turns(threadId: string): string[] {
      return engine.threadSnapshot(threadId).items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text);
    },
    notes(threadId: string): string[] {
      return engine.threadSnapshot(threadId).items.filter((i) => i.kind === "note").map((i) => (i as { text: string }).text);
    },
    /** A second engine on the same database: what a daemon restart is. */
    restart() { engine.shutdown(); engine = make(new Db(dir)); engines.push(engine); return engine; },
    cleanup() { for (const e of engines) e.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
  return s;
}


import type { JournalEntry } from "@covey/protocol";

const BASE = { oid: "base1", committedAt: "2026-09-21T09:00:00Z" };
const GREEN_ON_BASE = [{ name: "test", workflowName: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-21T09:30:00Z" }];

/** What the rules did about one event, as `rule/action:state`. */
const did = (e: JournalEntry) => e.actions.map((a) => `${a.rule}/${a.action}:${a.state}`);
const journal = (s: ReturnType<typeof setup>, kind: string) => s.db.listEvents({ kind, limit: 100 }).reverse();

test("an issue taken is an event, and the note is what its rule wrote", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.command({ type: "thread.takeIssue", threadId: "t1", issue: 94 });
  const [row] = journal(s, "issue.taken");
  assert.deepEqual(row!.event.data, { number: 94, title: "Let a thread take an issue" });
  assert.deepEqual(row!.event.links, [{ kind: "issue", label: "#94", url: "https://github.com/o/r/issues/94" }]);
  assert.deepEqual(did(row!), ["issue.note/note:done"]);
  assert.deepEqual(s.notes("t1"), ["Took issue #94 (Let a thread take an issue)."], "the note the reader saw before");
});

test("a pull request that opens is an event, and its rule starts the reviewers", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { merge: "auto" });
  const [row] = journal(s, "pr.opened");
  assert.deepEqual(row!.event.data, { role: "author", number: 101, url: opened.url, branch: "covey/t1", base: "main", policy: "auto", reviews: 0 });
  assert.deepEqual(row!.event.links.map((l) => l.label), ["#101"]);
  assert.deepEqual(did(row!), ["opened.review/review:done"]);
  assert.deepEqual(opened.reviewers, []);
  assert.equal(row!.event.machine, "m1");
  assert.equal(row!.event.project, "github.com/o/r");
});

test("a failed check is an event, one turn is what its rule sends, and a second poll adds neither", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  s.host.options.prs!["covey/t1"]!.checks = FAILED;
  await s.poll();
  const [row] = journal(s, "pr.checks");
  assert.equal((row!.event.data as { ci: string }).ci, "failing");
  assert.deepEqual((row!.event.data as { failed: string[] }).failed, ["test"]);
  assert.deepEqual(did(row!), ["news.turn/turn:done"]);
  assert.equal(s.turns("t1").length, 1);
  await s.poll();
  assert.equal(journal(s, "pr.checks").length, 1, "nothing new, nothing journaled");
  assert.equal(s.turns("t1").length, 1);
});

test("one poll's events share a batch and make one turn", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  const facts = s.host.options.prs!["covey/t1"]!;
  facts.checks = FAILED;
  facts.comments = [{ id: "c1", author: "someone", body: "please rename", createdAt: "2026-09-21T10:01:00Z", url: "https://x/c1", path: null, line: null }];
  await s.poll();
  const rows = s.db.listEvents({ thread: "t1", limit: 100 }).filter((r) => r.event.kind.startsWith("pr.") && r.event.kind !== "pr.opened");
  assert.deepEqual(rows.map((r) => r.event.kind).sort(), ["pr.checks", "pr.comment"]);
  assert.equal(new Set(rows.map((r) => r.event.batch)).size, 1);
  assert.equal(s.turns("t1").length, 1, "one batch, one turn, as before");
  assert.ok(rows.every((r) => did(r).join() === "news.turn/turn:done"));
});

test("a merge by a person is an event whose rule notes and archives, and no turn follows", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  s.host.options.prs!["covey/t1"]!.state = "MERGED";
  await s.poll();
  const [row] = journal(s, "pr.merged");
  assert.deepEqual(row!.event.data, { role: "author", by: null, method: null });
  assert.deepEqual(did(row!), ["merged.archive/note:done", "merged.archive/archive:done"]);
  assert.deepEqual(s.turns("t1"), []);
  assert.ok(s.thread("t1").archivedAt);
  const [archived] = journal(s, "thread.archived");
  assert.equal(archived!.event.cause, row!.event.id, "the archive says which merge put the thread away");
});

test("with archiveOnMerge off the same event is a turn, and the thread stays", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.engine.machine.settings = { ...s.engine.machine.settings, archiveOnMerge: false };
  s.newThread("t1");
  await s.open("t1");
  s.host.options.prs!["covey/t1"]!.state = "MERGED";
  await s.poll();
  const [row] = journal(s, "pr.merged");
  assert.deepEqual(did(row!), ["news.turn/turn:done"]);
  assert.equal(s.turns("t1").length, 1);
  assert.equal(s.thread("t1").archivedAt, null);
  assert.deepEqual(journal(s, "thread.archived"), []);
});

test("under auto, a ready pull request is an event and its rule merges; the merge it made says so", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1", { merge: "auto" });
  s.host.options.base = BASE;
  s.host.options.prs!["covey/t1"]!.checks = GREEN_ON_BASE;
  await s.poll();
  assert.deepEqual(s.host.merges, [{ number: 101, method: "merge" }]);
  const [ready] = journal(s, "pr.ready");
  assert.deepEqual(did(ready!), ["ready.merge/merge:done"]);
  const [merged] = journal(s, "pr.merged");
  assert.deepEqual(merged!.event.data, { role: "author", by: "covey", method: "merge" });
  assert.equal(merged!.event.cause, ready!.event.id, "the merge was made by the action of the ready event");
  assert.equal(merged!.event.batch, ready!.event.batch);
  assert.deepEqual(did(merged!), ["merged.archive/note:done", "merged.archive/archive:done"]);
  assert.equal(s.turns("t1").length, 0, "no turn: the merge is the end of the loop");
  assert.ok(s.thread("t1").archivedAt);
});

test("under manual, a ready pull request is an event once and merges nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  s.host.options.base = BASE;
  s.host.options.prs!["covey/t1"]!.checks = GREEN_ON_BASE;
  await s.poll();
  await s.poll();
  await s.poll();
  assert.deepEqual(s.host.merges, []);
  const rows = journal(s, "pr.ready");
  assert.equal(rows.length, 1, "ready is news when it becomes true, and not on every poll");
  assert.deepEqual(did(rows[0]!), [], "no rule asks a manual watch to merge");
  assert.equal((rows[0]!.event.data as { policy: string }).policy, "manual");
});

test("a merge that is held for a running turn is recorded as skipped, and tried again", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1", { merge: "auto" });
  s.host.options.base = BASE;
  s.hold();
  await s.command({ type: "turn.send", threadId: "t1", turnId: randomUUID(), text: "still working" });
  await settle();
  s.host.options.prs!["covey/t1"]!.checks = GREEN_ON_BASE;
  await s.poll();
  const [held] = journal(s, "pr.ready");
  assert.deepEqual(held!.actions.map((a) => [a.state, a.detail]), [["skipped", "a turn is running; the next poll tries again"]]);
  // The polls between the start of the hold and its end write nothing.
  await s.poll();
  await s.poll();
  assert.equal(journal(s, "pr.ready").length, 1, "one row when the hold starts, and none for each poll of about 30 seconds");
  assert.deepEqual(s.host.merges, []);
  await s.release();
  await s.poll();
  assert.equal(journal(s, "pr.ready").length, 2, "the merge's own row when the hold ends");
  assert.deepEqual(s.host.merges, [{ number: 101, method: "merge" }]);
});

test("a refusal from GitHub is two events, a failed merge and the turn that tells the agent", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1", { merge: "auto" });
  s.host.options.base = BASE;
  s.host.options.mergeFail = new Error("Pull request is not mergeable");
  s.host.options.prs!["covey/t1"]!.checks = GREEN_ON_BASE;
  await s.poll();
  const [ready] = journal(s, "pr.ready");
  assert.deepEqual(did(ready!), ["ready.merge/merge:failed"]);
  const [failed] = journal(s, "pr.mergeFailed");
  assert.equal(failed!.event.cause, ready!.event.id);
  assert.deepEqual(did(failed!), ["news.turn/turn:done"]);
  assert.match(s.turns("t1").at(-1)!, /not mergeable/);
  assert.equal(s.thread("t1").archivedAt, null);
});

test("a spent budget is an event, its rule writes the notes, and the turn has nothing left to send", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1", { maxRounds: 1 });
  const facts = s.host.options.prs!["covey/t1"]!;
  facts.checks = FAILED;
  await s.poll();
  facts.headRefOid = "1111111aaaa";
  await s.poll();
  const [row] = journal(s, "watch.budgetSpent");
  assert.deepEqual(row!.event.data, { role: "author", number: 101, rounds: 1, maxRounds: 1, held: ["checks"], first: true });
  assert.deepEqual(did(row!), ["budget.note/note:done"]);
  const second = journal(s, "pr.checks")[1]!;
  assert.deepEqual(second.actions.map((a) => [a.rule, a.state, a.detail]), [["news.turn", "skipped", "no turn to send"]]);
  assert.equal(s.turns("t1").length, 1);
  assert.match(s.notes("t1").at(-1)!, /stops waking this thread for more/);
});

test("a thread that finishes a turn is a thread.done event, and a thread that starts up is not", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.command({ type: "turn.send", threadId: "t1", turnId: randomUUID(), text: "do it" });
  await settle();
  const [row] = journal(s, "thread.done");
  assert.equal(row!.event.thread, "t1");
  assert.equal((row!.event.data as { lead: string }).lead, "done");
  assert.deepEqual(did(row!), [], "news, with no act");
  assert.deepEqual(journal(s, "thread.failed"), []);
  assert.deepEqual(journal(s, "thread.waiting"), []);
  s.restart();
  await s.command({ type: "thread.pin", threadId: "t1", pinned: true });
  assert.equal(journal(s, "thread.done").length, 1, "a new daemon with nothing to compare says nothing");
});

test("a turn that fails is a thread.failed event", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  s.cli.refusal = "the model is overloaded";
  await s.command({ type: "turn.send", threadId: "t1", turnId: randomUUID(), text: "do it" });
  await settle();
  assert.equal(journal(s, "thread.failed").length, 1);
  assert.deepEqual(journal(s, "thread.done"), []);
});

test("archiving a thread by hand is a thread.archived event with no cause", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.command({ type: "thread.archive", threadId: "t1", archived: true });
  const [row] = journal(s, "thread.archived");
  assert.equal(row!.event.cause, null);
  assert.deepEqual(row!.event.data, { title: "t1" });
  await s.command({ type: "thread.archive", threadId: "t1", archived: false });
  assert.equal(journal(s, "thread.archived").length, 1, "bringing it back is not an archive");
});

test("the journal holds no secret: a comment that carries one is written as the marker", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.command({ type: "thread.setSecrets", threadId: "t1", secrets: [{ key: "TOKEN", value: "hunter2-hunter2" }] });
  await s.open("t1");
  s.host.options.prs!["covey/t1"]!.comments = [{ id: "c1", author: "a", body: "the token is hunter2-hunter2", createdAt: "2026-09-21T10:01:00Z", url: "https://x/c1", path: null, line: null }];
  await s.poll();
  const [row] = journal(s, "pr.comment");
  assert.ok(row);
  assert.ok(!JSON.stringify(row).includes("hunter2-hunter2"));
});

test("a restart does not run an action again, and marks the one it cut short", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  s.host.options.prs!["covey/t1"]!.checks = FAILED;
  await s.poll();
  const [row] = journal(s, "pr.checks");
  s.db.setEventActions(row!.event.id, [{ rule: "news.turn", action: "turn", state: "started", detail: null, at: row!.actions[0]!.at }]);
  s.restart();
  const after = s.db.getEvent(row!.event.id)!;
  assert.equal(after.actions[0]!.state, "interrupted");
  await s.poll();
  assert.equal(s.turns("t1").length, 1, "and nothing is sent a second time");
});
