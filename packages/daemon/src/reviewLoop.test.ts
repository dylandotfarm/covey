/**
 * The automated review, driven through a whole engine.
 *
 * A thread opens a pull request, covey starts a review thread of its own, the
 * reviewer comments and decides, and the merge waits on it. The `gh` host is
 * `fakeHost`, so nothing reaches GitHub and nothing is reviewed anywhere but in
 * memory; the CLI is the auto-reply, so no Claude subprocess starts and the
 * brief covey sends the reviewer completes at once. The clock is a variable.
 *
 * The words and the arithmetic are `integrate/review.test.ts`, and what each
 * side of the review *hears* is `integrate/news.test.ts`. This file is about
 * the threads: that one is made, that its verdict reaches the author's row, and
 * that the gate holds.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";
import { fakeHost, pr } from "./integrate/testHost.js";
import { POLL_MAX_MS } from "./integrate/news.js";
import { REVIEW_TAGLINE } from "./integrate/review.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";
import { scratchRemote, git, head } from "./scratch.js";

// A command of an extension inherits this process's environment. Run inside a
// Claude Code session, that holds CLAUDECODE=1, and with COVEY_THREAD_ID it
// marks the command as a tool call of thread "t1": an archive of "t1" in
// another test file, read from /proc, would stop it.
delete process.env.CLAUDECODE;

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

/** A green check that started after the base head landed, so it is not stale. */
const GREEN = [{ name: "test", workflowName: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-10-02T09:30:00Z" }];

function thread(id: string): Thread {
  return {
    id, projectId: "p1", title: id, provider: "claude", sessionId: `sess-${id}`, model: null,
    permissionMode: "default", branch: `covey/${id}`, worktreePath: null, status: "idle", lastError: null,
    pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
    pinnedAt: null, movedTo: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-review-"));
  const db = new Db(dir);
  db.putProject({
    id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: "github.com/o/r",
    defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Project);
  let clock = Date.parse("2026-10-02T10:00:00Z");
  const cli = fakeCli();
  const host = fakeHost({
    canCreate: true, canMerge: true, canComment: true, prs: {},
    base: { oid: "deadbeef", committedAt: "2026-10-02T09:00:00Z" },
  });
  const engines: Engine[] = [];
  const make = (database: Db) => new Engine(database, { ...MACHINE }, { now: () => clock, spawn: autoReply(cli), forge: () => host });
  let engine = make(db);
  engines.push(engine);
  const s = {
    db, dir, host, cli,
    get engine() { return engine; },
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
    newThread(id: string) { db.putThread(thread(id)); return id; },
    command(cmd: Record<string, unknown>) { return engine.dispatch({ commandId: randomUUID(), ...cmd } as never); },
    /** Open a pull request, with one reviewer unless the case says otherwise. */
    async open(threadId: string, over: Record<string, unknown> = {}) {
      const opened = await engine.openPullRequest({ threadId, title: "Fold a chain away", body: "The change.", ...over });
      // The fake registers the pull request with no check on it, as GitHub does
      // the moment it is opened. Every case here is about the review, so the
      // build is green from the first poll.
      s.host.options.prs![`covey/${threadId}`]!.checks = GREEN;
      return opened;
    },
    async poll() { clock += POLL_MAX_MS; const polled = await engine.pollWatches(); await settle(); return polled; },
    thread(id: string): Thread { return db.getThread(id)!; },
    /** The reviewers of a thread's pull request, newest last. */
    reviewers(id: string) { return db.getThread(id)!.watch!.review!.reviewers; },
    /** Every review thread covey made, in the order it made them. */
    reviewThreads() { return db.listThreads().filter((t) => t.reviewOf).sort((a, b) => a.reviewOf!.index - b.reviewOf!.index); },
    turns(threadId: string): string[] {
      return engine.threadSnapshot(threadId).items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text);
    },
    notes(threadId: string): string[] {
      return engine.threadSnapshot(threadId).items.filter((i) => i.kind === "note").map((i) => (i as { text: string }).text);
    },
    restart() { engine.shutdown(); engine = make(new Db(dir)); engines.push(engine); return engine; },
    cleanup() { for (const e of engines) e.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
  return s;
}

// ---- starting the reviewer ---------------------------------------------------

test("opening a pull request starts a reviewer, and the reviewer is a thread under the author", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();

  assert.equal(opened.reviewers.length, 1, "one reviewer unless the caller says otherwise");
  const reviewer = s.thread(opened.reviewers[0]!);
  assert.equal(reviewer.reviewOf?.number, 101);
  assert.equal(reviewer.reviewOf?.authorThreadId, "t1");
  assert.equal(reviewer.reviewOf?.branch, "covey/t1");
  assert.deepEqual([reviewer.reviewOf?.index, reviewer.reviewOf?.of], [1, 1]);
  // The sidebar paints a child under its parent, which is where a reader looks.
  assert.equal(reviewer.origin?.by, "agent");
  assert.equal(reviewer.origin?.parentThreadId, "t1");
  assert.match(reviewer.title, /review #101/);
  assert.equal(reviewer.watch?.role, "reviewer");
  assert.equal(reviewer.watch?.number, 101);
  assert.equal(reviewer.watch?.merge, "manual", "a reviewer never merges");

  // The author's row records what the pull request now needs.
  assert.deepEqual(s.thread("t1").watch!.review, {
    required: 1,
    reviewers: [{ threadId: reviewer.id, index: 1, state: "reviewing", note: null, startedAt: s.reviewers("t1")[0]!.startedAt, decidedAt: null }],
  });
  assert.ok(s.notes("t1").some((n) => /Started 1 automated review of pull request #101/.test(n)), s.notes("t1").join("\n"));

  // The brief is a turn, not a note: only a turn starts the session that reads it.
  const brief = s.turns(reviewer.id);
  assert.equal(brief.length, 1);
  assert.match(brief[0]!, /covey review: you are the reviewer on pull request #101/);
  assert.match(brief[0]!, /#101 Fold a chain away/);
  assert.match(brief[0]!, /covey review approve/);
});

test("--no-review asks for none, and nothing waits on a review nobody started", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { reviews: 0 });
  await settle();
  assert.deepEqual(opened.reviewers, []);
  assert.equal(s.reviewThreads().length, 0);
  assert.equal(s.thread("t1").watch!.review, null);
  await s.poll();
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: true }, "green, and waiting on nobody");
});

test("two reviewers each get their own seat, and the pull request needs both", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { reviews: 2 });
  await settle();
  assert.equal(opened.reviewers.length, 2);
  assert.equal(s.thread("t1").watch!.review!.required, 2);
  const [one, two] = s.reviewThreads();
  assert.deepEqual([one!.reviewOf!.index, one!.reviewOf!.of], [1, 2]);
  assert.deepEqual([two!.reviewOf!.index, two!.reviewOf!.of], [2, 2]);
  assert.match(s.turns(one!.id)[0]!, /you are reviewer 1 of 2/);
  assert.match(s.turns(two!.id)[0]!, /you are reviewer 2 of 2/);
  assert.notEqual(one!.id, two!.id);
});

test("covey pr review adds a reviewer to a pull request that has one, and raises what it needs", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  await settle();
  const added = await s.engine.requestReview({ threadId: "t1" });
  await settle();
  assert.equal(added.required, 2);
  assert.equal(s.reviewThreads().length, 2);
  assert.deepEqual(s.reviewers("t1").map((r) => r.index), [1, 2]);
  // The first reviewer was told it was the only one. Its tagline is computed
  // from this row at comment time, so it must now say how many there are.
  assert.deepEqual(s.reviewThreads().map((t) => [t.reviewOf!.index, t.reviewOf!.of]), [[1, 2], [2, 2]]);
  await s.engine.commentPullRequest({ threadId: s.reviewThreads()[0]!.id, body: "A note." });
  assert.match(s.host.comments.at(-1)!.body, /\(reviewer 1 of 2\)/);
});

test("a reviewer does not ask for a reviewer, and a thread with no pull request cannot", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  await assert.rejects(
    () => s.engine.requestReview({ threadId: opened.reviewers[0]! }),
    (e: unknown) => e instanceof EngineError && e.code === "is_review",
  );
  s.newThread("t2");
  await assert.rejects(
    () => s.engine.requestReview({ threadId: "t2" }),
    (e: unknown) => e instanceof EngineError && e.code === "no_pull_request",
  );
});

test("more reviewers than one pull request may hold is refused", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1", { reviews: 0 });
  await settle();
  await assert.rejects(
    () => s.engine.requestReview({ threadId: "t1", count: 6 }),
    (e: unknown) => e instanceof EngineError && e.code === "too_many",
  );
  assert.equal(s.reviewThreads().length, 0, "none started, so none has to be undone");
});

// ---- the verdict -------------------------------------------------------------

test("a reviewer's comment carries the tagline, and the reviewer never hears its own words", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;

  await s.engine.commentPullRequest({ threadId: reviewerId, body: "`lines.ts` line 20 drops the last row." });
  const left = s.host.comments.at(-1)!;
  assert.equal(left.number, 101);
  assert.match(left.body, /^`lines\.ts` line 20 drops the last row\./);
  assert.match(left.body, new RegExp(REVIEW_TAGLINE, "i"), "covey adds the tagline; the reviewer never writes it");
  // Two guards, and the signature is the one that holds: covey signs the
  // comment with the thread that wrote it, and the URL goes on that thread's
  // own cursor as well.
  assert.match(left.body, new RegExp(`<!-- covey-thread: ${reviewerId} -->$`), "covey signs it; the reviewer never writes the marker");
  assert.deepEqual(s.thread(reviewerId).watch!.cursor.posted, [`https://github.com/o/r/pull/101#issuecomment-1`]);

  // The poll that follows is the whole point. GitHub lists this comment with no
  // URL — which is what the cursor could never cover — so without the
  // signature the reviewer is woken by its own review and asked to answer
  // itself, and under `auto` it never signs off.
  await s.poll();
  const watched = s.turns(reviewerId).filter((x) => x.startsWith("covey watch:"));
  assert.deepEqual(watched, [], "the reviewer hears nothing: it wrote the only comment there is");
  const heard = s.turns("t1").filter((x) => x.startsWith("covey watch:")).join("\n");
  assert.match(heard, /Comment by an automated covey review/, "the author hears it");
  assert.match(heard, /lines\.ts` line 20 drops the last row/);
  assert.doesNotMatch(heard, /covey-thread/, "and never sees the marker");

  // The author's comment carries no tagline: it is a person's thread's words.
  await s.engine.commentPullRequest({ threadId: "t1", body: "Fixed, thanks." });
  assert.doesNotMatch(s.host.comments.at(-1)!.body, new RegExp(REVIEW_TAGLINE, "i"));
  assert.match(s.host.comments.at(-1)!.body, /<!-- covey-thread: t1 -->$/, "every comment covey posts is signed, review or not");
});

test("asking for changes holds the merge, and the reviewer keeps reviewing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { merge: "auto" });
  await settle();
  const reviewerId = opened.reviewers[0]!;

  const out = await s.engine.reviewDecide({ threadId: reviewerId, verdict: "changes", body: "`lines.ts` line 20 drops the last row." });
  await settle();
  assert.deepEqual([out.signedOff, out.required], [0, 1]);
  assert.match(s.host.comments.at(-1)!.body, /Changes requested — from an automated covey review/);
  assert.equal(s.reviewers("t1")[0]!.state, "changesRequested");
  assert.equal(s.reviewers("t1")[0]!.note, "`lines.ts` line 20 drops the last row.");
  assert.equal(s.thread(reviewerId).archivedAt, null, "it has to read the author's answer");

  // The gate holds, under auto, with every GitHub fact green.
  await s.poll();
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: false, why: "an automated covey review asks for changes" });
  assert.equal(s.host.merges.length, 0, "nothing merged");
});

test("a pull request merged while a reviewer reads it archives the reviewer too, with no turn", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  const before = s.turns(reviewerId).length;

  // Somebody merged it over the review. There is nothing left to read.
  // The author's watch is stopped first, so this case is about the reviewer's
  // own poll: both watches see the same merge, and the author archiving its
  // reviewers is a second route to the same end that would hide this one.
  await s.command({ type: "thread.watch", threadId: "t1", number: null });
  s.host.options.prs!["covey/t1"]!.state = "MERGED";
  await s.poll();
  assert.equal(s.thread(reviewerId).watch!.state, "merged");
  assert.equal(s.turns(reviewerId).length, before, "a reviewer is not woken to say a merge happened");
  assert.match(s.notes(reviewerId).at(-1)!, /Pull request #101 merged: .*\nThere is nothing left to review\./s);
  assert.ok(s.thread(reviewerId).archivedAt);
  assert.equal(s.reviewers("t1")[0]!.state, "dropped", "its seat is over, and the author is reading the same merge");
});

test("a review that asks for changes with no words is refused before anything is posted", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const before = s.host.comments.length;
  await assert.rejects(
    () => s.engine.reviewDecide({ threadId: opened.reviewers[0]!, verdict: "changes", body: "   " }),
    (e: unknown) => e instanceof EngineError && e.code === "bad_body",
  );
  assert.equal(s.host.comments.length, before, "nothing went up");
  assert.equal(s.reviewers("t1")[0]!.state, "reviewing");
});

test("signing off records the verdict, archives the review thread, and lets the merge through", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { merge: "auto" });
  await settle();
  const reviewerId = opened.reviewers[0]!;

  // Before the sign-off the pull request is green by every GitHub fact, and
  // still not ready: the review is the one refusal GitHub knows nothing about.
  await s.poll();
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: false, why: "0 of 1 automated reviews have signed off" });
  assert.equal(s.host.merges.length, 0);

  const out = await s.engine.reviewDecide({ threadId: reviewerId, verdict: "approve", body: "Reads right, and the edge cases are covered." });
  await settle();
  assert.deepEqual([out.state, out.signedOff, out.required], ["signedOff", 1, 1]);
  assert.match(s.host.comments.at(-1)!.body, /Approved — from an automated covey review/);
  assert.equal(s.reviewers("t1")[0]!.state, "signedOff");
  assert.ok(s.reviewers("t1")[0]!.decidedAt);
  assert.ok(s.thread(reviewerId).archivedAt, "the review is over, so the thread hands its worktree back");
  assert.equal(s.thread(reviewerId).watch!.state, "dropped");

  await s.poll();
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: true });
  assert.deepEqual(s.host.merges, [{ number: 101, method: "merge" }], "covey merges, now that the review is in");
  // The same poll merged, so the thread is archived and hears none of this as
  // a turn. Nothing is lost: the note carries the whole batch — the reviewer's
  // own words, and the pass that is no longer blocked by the review. The review
  // is a `mergeBlock`, so the verdict is re-delivered the moment the block goes.
  assert.ok(s.thread("t1").archivedAt, "the merge is the end of the loop");
  const told = s.notes("t1").find((x) => /which signed off/.test(x))!;
  assert.ok(told, s.notes("t1").join("\n---\n"));
  assert.match(told, /Pull request #101 merged/);
  // A record of what happened, with nothing to do about it: the words the
  // review wrote, and the pass that is no longer blocked by it.
  assert.match(told, /The checks passed on \w+: 1 check succeeded\./);
  assert.doesNotMatch(told, /nothing to fix|next poll|Wait;/, "nobody can act on a note in an archived thread");
});

test("before the sign-off, a green pull request reads as blocked by the review", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  await settle();
  await s.poll();
  const told = s.turns("t1").find((x) => /The checks passed/.test(x))!;
  assert.ok(told, s.turns("t1").join("\n---\n"));
  // The one thing this must never say over a review that has not finished.
  assert.doesNotMatch(told, /nothing to fix/);
  assert.match(told, /Covey will not call the pull request ready yet: 0 of 1 automated reviews have signed off/);
});

test("under manual, a signed-off pull request is ready for a person and covey merges nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  await s.engine.reviewDecide({ threadId: opened.reviewers[0]!, verdict: "approve" });
  await settle();
  await s.poll();
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: true });
  assert.equal(s.host.merges.length, 0, "manual: a person merges");
  const told = s.turns("t1").find((x) => /which signed off/.test(x))!;
  assert.ok(told, s.turns("t1").join("\n---\n"));
  assert.match(told, /There is nothing to fix. The merge policy is manual: a person merges/);
});

test("two reviewers both have to sign off", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { reviews: 2, merge: "auto" });
  await settle();
  await s.engine.reviewDecide({ threadId: opened.reviewers[0]!, verdict: "approve" });
  await settle();
  await s.poll();
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: false, why: "1 of 2 automated reviews have signed off" });
  assert.equal(s.host.merges.length, 0);

  await s.engine.reviewDecide({ threadId: opened.reviewers[1]!, verdict: "approve" });
  await settle();
  await s.poll();
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: true });
  assert.equal(s.host.merges.length, 1);
});

test("`covey review` from a thread that reviews nothing is refused", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await assert.rejects(
    () => s.engine.reviewDecide({ threadId: "t1", verdict: "approve" }),
    (e: unknown) => e instanceof EngineError && e.code === "not_a_review",
  );
});

// ---- a review that ends with no verdict --------------------------------------

test("a review thread archived before it decided tells the author, and the merge stops waiting in silence", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { merge: "auto" });
  await settle();
  await s.command({ type: "thread.archive", threadId: opened.reviewers[0]!, archived: true });
  await settle();

  assert.equal(s.reviewers("t1")[0]!.state, "dropped");
  const told = s.turns("t1").find((x) => /ended with no verdict/.test(x));
  assert.ok(told, s.turns("t1").join("\n---\n"));
  assert.match(told!, /somebody archived the review thread before it decided/);
  assert.match(told!, /a person has to look/);

  await s.poll();
  const readiness = s.thread("t1").watch!.readiness!;
  assert.equal(readiness.ready, false);
  assert.match(readiness.ready === false ? readiness.why : "", /no automated review is left to sign off/);
  assert.equal(s.host.merges.length, 0, "a dropped reviewer never signs off, so auto never merges");
});

test("a reviewer archived because it signed off is not a dropped reviewer", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  await s.engine.reviewDecide({ threadId: opened.reviewers[0]!, verdict: "approve" });
  await settle();
  assert.equal(s.reviewers("t1")[0]!.state, "signedOff", "covey archives a reviewer itself the moment it signs off");
  assert.equal(s.turns("t1").filter((x) => /ended with no verdict/.test(x)).length, 0);
});

test("a reviewer deleted before it decided tells the author too", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  await s.command({ type: "thread.delete", threadId: opened.reviewers[0]! });
  await settle();
  assert.equal(s.reviewers("t1")[0]!.state, "dropped");
  assert.ok(s.turns("t1").some((x) => /somebody deleted the review thread/.test(x)));
});

test("the record survives a restart: the gate still holds after the daemon comes back", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { merge: "auto" });
  await settle();
  s.restart();
  assert.equal(s.thread("t1").watch!.review!.required, 1);
  assert.equal(s.thread(opened.reviewers[0]!).reviewOf?.number, 101);
  await s.poll();
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: false, why: "0 of 1 automated reviews have signed off" });
});

// ---- the worktree the reviewer reads ----------------------------------------

test("a review worktree sits on the branch under review and follows it", async (t) => {
  // The one fact only a real repository can prove, and the one that matters
  // most: the code in front of the reviewer has to be the code on the pull
  // request, not a fresh branch from the base.
  const remote = await scratchRemote();
  t.after(remote.drop);
  const dir = mkdtempSync(join(tmpdir(), "covey-review-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new Db(dir);
  const cli = fakeCli();
  const host = fakeHost({ canCreate: true, canComment: true, prs: {} });
  const engine = new Engine(db, { ...MACHINE, projectsDir: join(dir, "projects") }, { spawn: autoReply(cli), forge: () => host });
  t.after(() => engine.shutdown());
  const send = (cmd: Record<string, unknown>) => engine.dispatch({ commandId: randomUUID(), ...cmd } as never);

  await send({ type: "project.create", url: remote.url });
  const project = engine.shellSnapshot().projects[0]!;
  const authorId = randomUUID();
  await send({ type: "thread.create", projectId: project.id, threadId: authorId, sessionId: randomUUID() });
  const author = db.getThread(authorId)!;

  // The author's work: a commit on its own branch, pushed to the remote.
  await git(author.worktreePath!, "config", "user.email", "test@covey");
  await git(author.worktreePath!, "config", "user.name", "covey test");
  await git(author.worktreePath!, "commit", "-q", "--allow-empty", "-m", "the change under review");
  const change = await head(author.worktreePath!);
  await git(author.worktreePath!, "push", "-q", "origin", `HEAD:${author.branch!}`);
  host.options.prs = { [author.branch!]: pr({ number: 101, headRefName: author.branch!, title: "the change" }) };

  const opened = await engine.openPullRequest({ threadId: authorId, title: "the change", body: "." });
  await settle();
  const reviewer = db.getThread(opened.reviewers[0]!)!;
  assert.equal(await head(reviewer.worktreePath!), change, "the reviewer reads the pull request's own head");
  assert.notEqual(reviewer.branch, author.branch, "git refuses one branch in two worktrees, so the name is its own");
  // `git pull` is what the reviewer is told to run when the author pushes, and
  // it needs this. It also makes git itself refuse a push, which is the other
  // half of "never push to this branch".
  assert.equal(await git(reviewer.worktreePath!, "rev-parse", "--abbrev-ref", "@{upstream}"), `origin/${author.branch}`);

  // The author pushes again; the reviewer can reach the new head from where it is.
  await git(author.worktreePath!, "commit", "-q", "--allow-empty", "-m", "the fix");
  const fix = await head(author.worktreePath!);
  await git(author.worktreePath!, "push", "-q", "origin", `HEAD:${author.branch!}`);
  await git(reviewer.worktreePath!, "pull", "-q");
  assert.equal(await head(reviewer.worktreePath!), fix);
});

test("archiving the author winds up its reviewers: no session outlives the work", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { reviews: 2 });
  await settle();
  assert.equal(s.reviewThreads().filter((x) => !x.archivedAt).length, 2);

  await s.command({ type: "thread.archive", threadId: "t1", archived: true });
  await settle();
  assert.deepEqual(s.reviewThreads().map((x) => !!x.archivedAt), [true, true]);
  assert.deepEqual(s.reviewers("t1").map((r) => r.state), ["dropped", "dropped"]);
  assert.deepEqual(s.reviewers("t1").map((r) => r.note), ["the thread that wrote the change was archived", "the thread that wrote the change was archived"]);
  // The reader has just archived this thread; it must not be woken to be told
  // that the review it no longer cares about did not finish.
  assert.equal(s.turns("t1").filter((x) => /ended with no verdict/.test(x)).length, 0, s.turns("t1").join("\n---\n"));
  assert.ok(opened.reviewers.every((id) => s.thread(id).watch!.state === "dropped"));
});

test("a reviewer that signed off is left alone when the author is archived", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  await s.engine.reviewDecide({ threadId: opened.reviewers[0]!, verdict: "approve", body: "Good." });
  await settle();
  await s.command({ type: "thread.archive", threadId: "t1", archived: true });
  await settle();
  assert.equal(s.reviewers("t1")[0]!.state, "signedOff", "a verdict is not undone by archiving the author");
  assert.equal(s.reviewers("t1")[0]!.note, "Good.");
});

test("deleting the author archives its reviewers, and leaves no turn behind", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  await s.command({ type: "thread.delete", threadId: "t1" });
  await settle();
  assert.equal(s.db.getThread("t1"), null, "the author's row is gone");
  assert.ok(s.thread(opened.reviewers[0]!).archivedAt);
});

test("a reviewer out of rounds hears the merge, rather than blocking over a pull request that landed", async (t) => {
  // `news` collects a reviewer's `head` event before its `MERGED` return, so
  // `[head, merged]` is a real batch. A reviewer whose rounds were gone read
  // that as "the budget is spent", ended `blocked`, and told the author its
  // review was dropped for running out of rounds — about a pull request that
  // had already merged.
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  const facts = s.host.options.prs!["covey/t1"]!;
  await s.poll();
  // Three pushes spend a reviewer's budget of three: reading a new diff is its
  // work, and that is the one thing that costs it a round.
  for (const sha of ["aaa1111", "bbb2222", "ccc3333"]) { facts.headRefOid = sha; await s.poll(); }
  assert.equal(s.thread(reviewerId).watch!.rounds, 3);
  assert.equal(s.thread(reviewerId).watch!.state, "watching");

  // The author merged. The push and the merge arrive in one batch. The author's
  // watch is stopped first, so what the reviewer does is read from its own poll
  // and not from whichever of the two watches the clock let finish first.
  await s.command({ type: "thread.watch", threadId: "t1", number: null });
  facts.headRefOid = "ddd4444";
  facts.state = "MERGED";
  await s.poll();
  const w = s.thread(reviewerId).watch!;
  assert.equal(w.state, "merged", "the pull request is over, so the budget has nothing left to bound");
  assert.match(w.reason!, /merged/);
  // The merge costs no turn: the reviewer is archived with the news in a note,
  // and the push that came with it is in there too.
  assert.ok(s.thread(reviewerId).archivedAt);
  const told = s.notes(reviewerId).at(-1)!;
  assert.match(told, /Pull request #101 merged: .*\nThere is nothing left to review\./s);
  assert.match(told, /The author pushed ddd4444/);
  assert.match(s.reviewers("t1")[0]!.note!, /the pull request was merged/, "and the author is told why, in the words that are true");
});

// ---- a reviewer never outlives the work it was for ---------------------------

test("a sign-off from inside the reviewer's own turn archives the thread when the turn ends", async (t) => {
  // `covey review approve` is a command the reviewer runs *during* its turn, so
  // the thread is always busy at the moment it decides and a plain archive is
  // refused as `busy`. Ten reviewers of one afternoon stayed on the sidebar for
  // that, each with a warning note nobody reads and nothing left to wake it.
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;

  s.cli.held = true;
  await s.command({ type: "turn.send", threadId: reviewerId, turnId: randomUUID(), text: "read the change" });
  await settle();
  assert.equal(s.thread(reviewerId).latestTurn?.state, "running");

  await s.engine.reviewDecide({ threadId: reviewerId, verdict: "approve", body: "Reads right." });
  await settle();
  assert.equal(s.reviewers("t1")[0]!.state, "signedOff", "the verdict is recorded at once either way");
  assert.equal(s.thread(reviewerId).archivedAt, null, "but the worktree waits for the turn that is writing in it");

  s.cli.held = false;
  s.cli.release();
  await settle();
  assert.ok(s.thread(reviewerId).archivedAt, "and the archive lands at the end of that turn");
  assert.deepEqual(s.notes(reviewerId).filter((n) => /Could not archive/.test(n)), []);
});

test("archiving the author winds up a reviewer that asked for changes", async (t) => {
  // A reviewer is wound up by what its author is, never by what its verdict
  // was. One that asked for changes is waiting on an author that is no longer
  // working, so it waits for ever: `reviewing` as the test for "still here"
  // left it with a session and a worktree and nothing to do with either.
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  await s.engine.reviewDecide({ threadId: reviewerId, verdict: "changes", body: "Name the file in the note." });
  await settle();
  assert.equal(s.thread(reviewerId).archivedAt, null, "it is waiting on the author's push");

  await s.command({ type: "thread.archive", threadId: "t1", archived: true });
  await settle();
  assert.ok(s.thread(reviewerId).archivedAt, "and there is no push coming");
  assert.equal(s.reviewers("t1")[0]!.state, "changesRequested", "the verdict stands: only one that had not decided is a drop");
  assert.equal(s.turns("t1").filter((x) => /ended with no verdict/.test(x)).length, 0);
});

test("a restart puts away the review threads an earlier refusal left behind", async (t) => {
  // `archivePending` is memory only, so a daemon that restarts between a
  // sign-off and the end of that turn forgets the archive it owed. Nothing
  // polls such a thread and nothing wakes it, so without this repair the row
  // stays on the sidebar for good.
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;

  // The state the refusal left: the seat says the review signed off, and the
  // review thread is still here.
  const author = s.thread("t1");
  author.watch!.review = {
    required: 1,
    reviewers: [{ ...s.reviewers("t1")[0]!, state: "signedOff", note: "Good.", decidedAt: "2026-10-02T10:30:00Z" }],
  };
  s.db.putThread(author);
  assert.equal(s.thread(reviewerId).archivedAt, null);

  const engine = s.restart();
  await engine.sweepFinishedReviewers();
  await settle();
  assert.ok(s.db.getThread(reviewerId)!.archivedAt, "the review is over, so the thread goes");
  assert.equal(s.db.getThread("t1")!.archivedAt, null, "and the author it reviewed is left alone");
});

test("a closed pull request archives its reviewer, after it has read why", async (t) => {
  // The merge end archives the reviewer; the close end left it hidden on a
  // branch nothing will look at again, with no watch and nothing to wake it.
  // Unlike a spent budget there is nobody coming to read it.
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  s.cli.held = true;
  s.host.options.prs!["covey/t1"]!.state = "CLOSED";
  await s.poll();

  // The news goes as a turn, so the archive waits for it: a reviewer is told
  // why it is finished before its worktree goes.
  assert.equal(s.thread(reviewerId).watch!.state, "closed");
  assert.match(s.turns(reviewerId).at(-1)!, /closed/);
  assert.equal(s.thread(reviewerId).archivedAt, null, "the turn is still running");

  s.cli.held = false;
  s.cli.release();
  await settle();
  assert.ok(s.thread(reviewerId).archivedAt, "and the thread goes at the end of it");
  assert.equal(s.thread("t1").archivedAt, null, "the author may reopen, so it stays");
});

test("the restart repair puts away a reviewer whose pull request closed", async (t) => {
  // The archive above waits for a turn and `archivePending` is memory only, so
  // a restart inside that turn loses it exactly as a restart inside a sign-off
  // does. The seat says `dropped` here and a `dropped` seat is the one the
  // sweep will not act on, so this is read from the reviewer's own watch.
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  s.cli.held = true;
  s.host.options.prs!["covey/t1"]!.state = "CLOSED";
  await s.poll();
  assert.equal(s.reviewers("t1")[0]!.state, "dropped", "the seat alone cannot tell this from a spent budget");
  assert.equal(s.thread(reviewerId).archivedAt, null);

  const engine = s.restart();
  await engine.sweepFinishedReviewers();
  await settle();
  assert.ok(s.db.getThread(reviewerId)!.archivedAt, "the restart lost the archive, and the sweep makes it good");
});

test("the restart repair leaves the reviewer a spent budget kept", async (t) => {
  // A reviewer out of rounds is `dropped` on the seat and alive on purpose: the
  // watch ends `blocked`, covey says a person has to read the change, and the
  // worktree stays on the branch so that person has the review and the code
  // together. A sweep that read `dropped` as "over" took, at the next start,
  // exactly what that path meant to keep.
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  const facts = s.host.options.prs!["covey/t1"]!;
  // Only the reviewer polls, so the verdict this writes onto the author's row
  // is not raced by the author's own poll writing that row back.
  await s.command({ type: "thread.watch", threadId: "t1", number: null });
  await s.poll();
  // A reviewer's budget of three is spent by three pushes; the fourth is the
  // one that finds nothing left.
  for (const sha of ["aaa1111", "bbb2222", "ccc3333", "ddd4444"]) { facts.headRefOid = sha; await s.poll(); }
  assert.equal(s.thread(reviewerId).watch!.state, "blocked", "the budget ended the watch");
  assert.equal(s.reviewers("t1")[0]!.state, "dropped");
  assert.equal(s.thread(reviewerId).archivedAt, null, "and the thread stayed, which is the point");

  const engine = s.restart();
  await engine.sweepFinishedReviewers();
  await settle();
  assert.equal(s.db.getThread(reviewerId)!.archivedAt, null, "the repair must not undo that");
});

test("the restart repair leaves a reviewer that is still reading", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();

  const engine = s.restart();
  await engine.sweepFinishedReviewers();
  await settle();
  assert.equal(s.db.getThread(opened.reviewers[0]!)!.archivedAt, null, "it has not decided, so it has work");
});

// ---- the record and the pull request, when they disagree (#237) -------------
//
// The seat is covey's record and the comment is the artefact, and `reviewDecide`
// writes them a moment apart. A poll that held the author's row across its `gh`
// read put the old verdict back over a sign-off, and nothing read the sign-off
// again: the comment was already behind the cursor, so the merge waited for a
// review that had signed off.

test("a verdict written while a poll reads GitHub is not put back by that poll", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  await settle();
  const reviewer = s.reviewThreads()[0]!;
  await s.engine.reviewDecide({ threadId: reviewer.id, verdict: "changes", body: "One item holds this up." });
  await settle();
  assert.equal(s.reviewers("t1")[0]!.state, "changesRequested");

  // Only the author's watch is due, so the window under test is the one that
  // holds the author's row.
  s.advance(POLL_MAX_MS);
  const rt = s.thread(reviewer.id);
  rt.watch!.polledAt = new Date(s.now()).toISOString();
  s.db.putThread(rt);

  // The reviewer signs off inside the poll's own `gh` read, which is where the
  // 35 seconds between a sign-off and the next push put it.
  const base = s.host.baseHead;
  s.host.baseHead = async (ref: string) => {
    s.host.baseHead = base;
    await s.engine.reviewDecide({ threadId: reviewer.id, verdict: "approve", body: "2f34ff8 fixes the blocking item." });
    await s.command({ type: "thread.rename", threadId: "t1", title: "renamed in the window" });
    return base(ref);
  };
  await s.engine.pollWatches();
  await settle();

  const seat = s.reviewers("t1")[0]!;
  assert.equal(seat.state, "signedOff", "the sign-off stands");
  assert.equal(seat.note, "2f34ff8 fixes the blocking item.");
  // The verdict is only the one that cost a merge. A poll writes its watch and
  // nothing else, so every other write of that window stands too.
  assert.equal(s.thread("t1").title, "renamed in the window");
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: true });
});

test("a poll writes its watch and nothing else, so the merge it makes undoes no write beside it", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1", { merge: "auto" });
  await settle();
  const reviewer = s.reviewThreads()[0]!;
  await s.engine.reviewDecide({ threadId: reviewer.id, verdict: "approve", body: "Nothing holds it up." });
  await settle();

  // The merge is the one `gh` call left that runs with the row in hand.
  const merge = s.host.mergePullRequest!;
  s.host.mergePullRequest = async (number: number, method: never) => {
    s.host.mergePullRequest = merge;
    await s.command({ type: "thread.rename", threadId: "t1", title: "renamed under the merge" });
    return merge(number, method);
  };
  await s.poll();

  assert.equal(s.thread("t1").watch!.state, "merged");
  assert.equal(s.thread("t1").title, "renamed under the merge");
});

test("a seat that lost the write is repaired from the comment on the pull request", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  await settle();
  const reviewer = s.reviewThreads()[0]!;
  await s.engine.reviewDecide({ threadId: reviewer.id, verdict: "approve", body: "Nothing holds it up." });
  await settle();

  // The row as #237 left it: the sign-off is on the pull request, and the seat
  // still says what the reviewer asked for before it.
  const author = s.thread("t1");
  author.watch!.review!.reviewers[0] = {
    ...author.watch!.review!.reviewers[0]!,
    state: "changesRequested", note: "One item holds this up.", decidedAt: "2026-09-01T00:00:00Z",
  };
  s.db.putThread(author);
  assert.equal(s.thread("t1").watch!.readiness?.ready, undefined);

  await s.poll();

  const seat = s.reviewers("t1")[0]!;
  assert.equal(seat.state, "signedOff");
  assert.equal(seat.note, "Nothing holds it up.", "and the words are the ones it signed off with");
  assert.deepEqual(s.thread("t1").watch!.readiness, { ready: true }, "so the pull request is ready again");
});

test("a comment older than the seat changes nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  await s.open("t1");
  await settle();
  const reviewer = s.reviewThreads()[0]!;
  await s.engine.reviewDecide({ threadId: reviewer.id, verdict: "changes", body: "One item holds this up." });
  await settle();
  const before = s.reviewers("t1")[0]!;
  await s.poll();
  // The fake dates every comment before the clock, so the record stands: what
  // the daemon wrote is never undone by an older copy of itself.
  assert.deepEqual(s.reviewers("t1")[0], before);
});

// ---- the journal of events (#251, step 3) -------------------------------------

/** What the rules did about one journal row, as `rule/action:state`. */
const didRow = (e: { actions: { rule: string; action: string; state: string }[] }) => e.actions.map((a) => `${a.rule}/${a.action}:${a.state}`);

test("a pull request that opens with a reviewer is an event whose rule starts the reviewer", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const [row] = s.db.listEvents({ kind: "pr.opened" });
  assert.equal((row!.event.data as { reviews: number }).reviews, 1);
  assert.deepEqual(didRow(row!), ["opened.review/review:done"]);
  assert.equal(row!.actions[0]!.detail, "1 reviewer started");
  assert.equal(opened.reviewers.length, 1);
});

test("a sign-off is an event whose rules note and archive the reviewer, and the archive names its cause", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  await s.engine.reviewDecide({ threadId: reviewerId, verdict: "approve", body: "Reads right." });
  await settle();
  const [row] = s.db.listEvents({ kind: "review.signedOff" });
  assert.equal(row!.event.thread, reviewerId, "the event is about the reviewer");
  assert.deepEqual(row!.event.data, { author: "t1", number: 101, signedOff: 1, required: 1, note: "Reads right." });
  assert.deepEqual(didRow(row!), ["signedoff.note/note:done", "signedoff.note/archive:done"]);
  assert.ok(s.thread(reviewerId).archivedAt);
  assert.match(s.notes(reviewerId).find((n) => /Signed off/.test(n))!, /1 of 1 automated reviews have signed off/);
  const [archived] = s.db.listEvents({ kind: "thread.archived", thread: reviewerId });
  assert.equal(archived!.event.cause, row!.event.id);
});

test("asking for changes is an event whose rule notes, and the reviewer stays", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  await s.engine.reviewDecide({ threadId: reviewerId, verdict: "changes", body: "Rename it." });
  await settle();
  const [row] = s.db.listEvents({ kind: "review.changesRequested" });
  assert.deepEqual(didRow(row!), ["changes.note/note:done"]);
  assert.equal(s.thread(reviewerId).archivedAt, null);
});

test("a dropped review is an event: a turn for an author that watches, and a note for one that does not", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1", { merge: "auto" });
  await settle();
  await s.command({ type: "thread.archive", threadId: opened.reviewers[0]!, archived: true });
  await settle();
  const [row] = s.db.listEvents({ kind: "review.dropped" });
  assert.deepEqual(row!.event.data, { author: "t1", number: 101, why: "somebody archived the review thread before it decided", watching: true });
  assert.deepEqual(didRow(row!), ["dropped.turn/turn:done"]);
  assert.ok(s.turns("t1").some((x) => /ended with no verdict/.test(x)));

  // The same drop on a pull request nobody watches any more is a note.
  s.newThread("t2");
  const second = await s.open("t2");
  await settle();
  const author = s.thread("t2");
  author.watch = { ...author.watch!, state: "dropped" };
  s.db.putThread(author);
  await s.command({ type: "thread.archive", threadId: second.reviewers[0]!, archived: true });
  await settle();
  const [quiet] = s.db.listEvents({ kind: "review.dropped", limit: 1 });
  assert.equal((quiet!.event.data as { watching: boolean }).watching, false);
  assert.deepEqual(didRow(quiet!), ["dropped.note/note:done"]);
  assert.ok(s.notes("t2").some((x) => /ended with no verdict/.test(x)));
});

test("a reviewer that is out of rounds is an event: the rules write one note and make no turn, and the author hears it dropped", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.newThread("t1");
  const opened = await s.open("t1");
  await settle();
  const reviewerId = opened.reviewers[0]!;
  const facts = s.host.options.prs!["covey/t1"]!;
  await s.poll();
  // Three pushes spend the reviewer's three rounds, and the fourth is the one that finds it spent.
  for (const sha of ["aaa1111", "bbb2222", "ccc3333", "ddd4444"]) { facts.headRefOid = sha; await s.poll(); }
  await settle();
  const spent = s.db.listEvents({ kind: "watch.budgetSpent", thread: reviewerId });
  assert.equal(spent.length, 1);
  assert.equal((spent[0]!.event.data as { role: string }).role, "reviewer");
  assert.deepEqual(didRow(spent[0]!), ["budget.reviewer/note:done"]);
  const pushed = s.db.listEvents({ kind: "pr.pushed", thread: reviewerId })[0]!;
  assert.deepEqual(didRow(pushed), [], "the exclusive rule took the turn away");
  assert.equal(s.thread(reviewerId).watch!.state, "blocked");
  assert.equal(s.db.listEvents({ kind: "review.dropped" }).length, 1);
});

// ---- the review-pass sample: a push that leaves the diff as it was (#313) -------

const SAMPLE = fileURLToPath(new URL("../../../examples/extensions/review-pass", import.meta.url));

/**
 * A `covey` program that answers `covey decide` with one choice, so the
 * sample runs whole with no model. The sample finds it through `COVEY_BIN`.
 */
function fakeCovey(dir: string, choice: string): string {
  const bin = join(dir, "fake-covey.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
let input = ""; process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const req = JSON.parse(input);
  if (process.argv[2] !== "decide" || !req.questions.action) process.exit(1);
  process.stdout.write(JSON.stringify({ model: "fake", threshold: 0.7, answers: { action: { type: "choice", choice: ${JSON.stringify(choice)}, p: 0.95, sure: true } } }) + "\\n");
});
`);
  chmodSync(bin, 0o755);
  return bin;
}

/** An author with one pushed commit and a reviewer that has polled it, then a second push. */
async function pushCase(t: { after(f: () => void): void }, o: { on: boolean; change: boolean; model?: string }) {
  const remote = await scratchRemote();
  t.after(remote.drop);
  const dir = mkdtempSync(join(tmpdir(), "covey-review-pass-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const was = process.env.COVEY_BIN;
  process.env.COVEY_BIN = fakeCovey(dir, o.model ?? "skip");
  t.after(() => { if (was === undefined) delete process.env.COVEY_BIN; else process.env.COVEY_BIN = was; });
  const db = new Db(dir);
  const host = fakeHost({ canCreate: true, canComment: true, prs: {} });
  let clock = Date.parse("2026-10-02T10:00:00Z");
  const engine = new Engine(db, { ...MACHINE, projectsDir: join(dir, "projects") }, { now: () => clock, spawn: autoReply(fakeCli()), forge: () => host, extensionsDir: join(dir, "extensions") });
  t.after(() => engine.shutdown());
  if (o.on) {
    cpSync(SAMPLE, join(dir, "extensions", "review-pass"), { recursive: true });
    const saved = engine.extensionSave({ name: "review-pass", scope: { kind: "covey" }, rev: null });
    engine.extensionApprove({ name: "review-pass", hash: saved.hash!, rev: saved.rev }, "");
  }
  const send = (cmd: Record<string, unknown>) => engine.dispatch({ commandId: randomUUID(), ...cmd } as never);
  await send({ type: "project.create", url: remote.url });
  const project = engine.shellSnapshot().projects[0]!;
  const authorId = randomUUID();
  await send({ type: "thread.create", projectId: project.id, threadId: authorId, sessionId: randomUUID() });
  const author = db.getThread(authorId)!;
  const wt = author.worktreePath!;
  await git(wt, "config", "user.email", "test@covey");
  await git(wt, "config", "user.name", "covey test");
  await git(wt, "commit", "-q", "--allow-empty", "-m", "the change under review");
  await git(wt, "push", "-q", "origin", `HEAD:${author.branch!}`);
  host.options.prs = { [author.branch!]: pr({ number: 101, headRefName: author.branch!, title: "the change", headRefOid: await head(wt) }) };
  const opened = await engine.openPullRequest({ threadId: authorId, title: "the change", body: "." });
  await settle();
  const reviewerId = opened.reviewers[0]!;
  host.options.prs[author.branch!]!.headRefOid = await head(wt);
  const poll = async () => { clock += POLL_MAX_MS; await engine.pollWatches(); await settle(); };
  await poll();
  const turns = () => engine.threadSnapshot(reviewerId).items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text);
  const before = turns().length;
  // The second push: an empty commit leaves the diff as it was; a file changes it.
  if (o.change) { writeFileSync(join(wt, "fix.txt"), "fix\n"); await git(wt, "add", "."); await git(wt, "commit", "-q", "-m", "the fix"); }
  else await git(wt, "commit", "-q", "--allow-empty", "-m", "merge of the base, as far as the diff goes");
  await git(wt, "push", "-q", "origin", `HEAD:${author.branch!}`);
  host.options.prs[author.branch!]!.headRefOid = await head(wt);
  await poll();
  const notes = (id: string) => engine.threadSnapshot(id).items.filter((i) => i.kind === "note").map((i) => (i as { text: string }).text);
  return { sent: turns().length - before, lastTurn: turns().at(-1) ?? "", reviewerNotes: notes(reviewerId), authorNotes: notes(authorId) };
}

test("the review-pass sample: a push that leaves the diff as it was does not wake the reviewer, and a note says so", async (t) => {
  const r = await pushCase(t, { on: true, change: false });
  assert.equal(r.sent, 0, "no turn");
  assert.match(r.reviewerNotes.at(-1)!, /The review-pass sample did not wake the reviewer: the push left the diff of the pull request as it was/);
  assert.match(r.authorNotes.at(-1)!, /did not wake the reviewer/, "the author's thread says it too, because the reviewer is hidden");
});

test("with no extension the same push wakes the reviewer", async (t) => {
  const r = await pushCase(t, { on: false, change: false });
  assert.equal(r.sent, 1);
});

test("the review-pass sample: a push that changes the diff always wakes the reviewer", async (t) => {
  const r = await pushCase(t, { on: true, change: true });
  assert.equal(r.sent, 1);
  assert.doesNotMatch(r.reviewerNotes.join("\n"), /did not wake/);
});

test("the review-pass sample: a wake from the model sends the turn, and the turn says why", async (t) => {
  const r = await pushCase(t, { on: true, change: false, model: "wake" });
  assert.equal(r.sent, 1);
  assert.match(r.lastTurn, /The review-pass sample woke you: the decision model asked for a read \(0\.95\)\./);
});
