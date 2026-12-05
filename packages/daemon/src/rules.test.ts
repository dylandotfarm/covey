/**
 * The rule table of #251 step 3, with no daemon: which events match which
 * rules, and which acts a batch calls for. The table is today's behaviour, so
 * these cases are the list of acts covey makes after an event.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoveyEvent, CoveyEventKind, EventDataMap } from "@covey/protocol";
import { COVEY_EVENT_KINDS } from "@covey/protocol";
import { DEFAULT_RULES, matches, planBatch, rulesFor } from "./rules.js";

let n = 0;
function ev<K extends CoveyEventKind>(kind: K, data: EventDataMap[K], thread = "t1"): CoveyEvent {
  return { id: `e${++n}`, kind, at: "2026-12-05T10:00:00.000Z", source: "covey", machine: "m1", fleet: null, project: "p", thread, batch: "b1", cause: null, links: [], data } as CoveyEvent;
}
const plan = (events: CoveyEvent[], archiveOnMerge: boolean | null = null, ran: string[] = []) =>
  planBatch(rulesFor({ archiveOnMerge }), events, new Set(ran)).map((p) => `${p.rule}/${p.action}`);

test("every rule has one id, and every id is one rule", () => {
  const ids = DEFAULT_RULES.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a rule matches by kind, and by the exact fields of its data", () => {
  const merge = DEFAULT_RULES.find((r) => r.id === "ready.merge")!;
  assert.equal(matches(merge, ev("pr.ready", { role: "author", policy: "auto", head: "h", method: "merge" })), true);
  assert.equal(matches(merge, ev("pr.ready", { role: "author", policy: "manual", head: "h", method: "merge" })), false, "a manual watch merges nothing");
  assert.equal(matches(merge, ev("pr.conflict", { role: "author", head: "h" })), false);
});

test("a watch's news is one turn, however many events the batch holds", () => {
  const batch = [
    ev("pr.checks", { role: "author", ci: "failing", head: "h", failed: ["ci / test"], block: null }),
    ev("pr.comment", { role: "author", author: "a", body: "b", url: null, path: null, line: null }),
    ev("pr.conflict", { role: "author", head: "h" }),
  ];
  assert.deepEqual(plan(batch), ["news.turn/turn"]);
});

test("a merge notes and archives the thread, and the batch makes no turn", () => {
  const batch = [
    ev("pr.comment", { role: "author", author: "a", body: "b", url: null, path: null, line: null }),
    ev("pr.merged", { role: "author", by: null, method: null }),
  ];
  assert.deepEqual(plan(batch), ["merged.archive/note", "merged.archive/archive"]);
});

test("archiveOnMerge off switches the archive rule off, and the merge is a turn", () => {
  assert.deepEqual(plan([ev("pr.merged", { role: "author", by: null, method: null })], false), ["news.turn/turn"]);
  assert.equal(rulesFor({ archiveOnMerge: false }).find((r) => r.id === "merged.archive")!.off, true);
  assert.equal(rulesFor({ archiveOnMerge: null }).find((r) => r.id === "merged.archive")!.off, undefined, "null reads as on");
  assert.equal(DEFAULT_RULES.find((r) => r.id === "merged.archive")!.off, undefined, "the table itself is never changed");
});

test("under auto a ready pull request is a merge, and it runs before every other act", () => {
  const ready = ev("pr.ready", { role: "author", policy: "auto", head: "h", method: "merge" });
  const checks = ev("pr.checks", { role: "author", ci: "passing", head: "h", failed: [], block: null });
  assert.deepEqual(plan([checks, ready]), ["ready.merge/merge", "news.turn/turn"]);
  const merged = ev("pr.merged", { role: "author", by: "covey", method: "merge" });
  assert.deepEqual(plan([checks, ready, merged], null, ["ready.merge/merge"]), ["merged.archive/note", "merged.archive/archive"], "once it merged, the archive is the whole of what follows");
});

test("a reviewer whose budget is spent makes no turn, and an author's still may", () => {
  const checks = ev("pr.checks", { role: "reviewer", ci: "failing", head: "h", failed: [], block: null });
  const spent = (role: "author" | "reviewer") => ev("watch.budgetSpent", { role, number: 1, rounds: 3, maxRounds: 3, held: ["checks"], first: true });
  assert.deepEqual(plan([checks, spent("reviewer")]), ["budget.reviewer/note"]);
  assert.deepEqual(plan([checks, spent("author")]), ["budget.note/note", "news.turn/turn"]);
});

test("a closed pull request is a turn, and a reviewer's seat is archived after it", () => {
  assert.deepEqual(plan([ev("pr.closed", { role: "author" })]), ["news.turn/turn"]);
  assert.deepEqual(plan([ev("pr.closed", { role: "reviewer" })]), ["news.turn/turn", "reviewer.closed.archive/archive"]);
});

test("a pull request that opened gets its reviewers, and an issue taken is noted", () => {
  assert.deepEqual(plan([ev("pr.opened", { role: "author", number: 1, url: "u", branch: "b", base: "main", policy: "manual", reviews: 1 })]), ["opened.review/review"]);
  assert.deepEqual(plan([ev("issue.taken", { number: 1, title: null })]), ["issue.note/note"]);
});

test("a review that signs off is noted and archived; one that asks for changes is only noted", () => {
  assert.deepEqual(plan([ev("review.signedOff", { author: "a", number: 1, signedOff: 1, required: 1, note: null })]), ["signedoff.note/note", "signedoff.note/archive"]);
  assert.deepEqual(plan([ev("review.changesRequested", { author: "a", number: 1, note: null })]), ["changes.note/note"]);
});

test("a dropped review tells the author as a turn while it watches, and as a note when it does not", () => {
  assert.deepEqual(plan([ev("review.dropped", { author: "a", number: 1, why: "w", watching: true })]), ["dropped.turn/turn"]);
  assert.deepEqual(plan([ev("review.dropped", { author: "a", number: 1, why: "w", watching: false })]), ["dropped.note/note"]);
});

test("a timer is a turn, a limit that hit is a note, and one that reset is a turn", () => {
  assert.deepEqual(plan([ev("timer.fired", { round: 1, note: null })]), ["timer.turn/turn"]);
  assert.deepEqual(plan([ev("limit.hit", { round: 1, dueAt: "d", resetsAt: null })]), ["limit.note/note"]);
  assert.deepEqual(plan([ev("limit.reset", { round: 1 })]), ["limit.turn/turn"]);
});

test("the events that are only news have no act", () => {
  for (const kind of ["thread.done", "thread.failed", "thread.waiting"] as const) assert.deepEqual(plan([ev(kind, { lead: "l", title: "t" })]), [], kind);
  assert.deepEqual(plan([ev("thread.archived", { title: "t" })]), []);
  assert.deepEqual(plan([ev("pr.ready", { role: "author", policy: "manual", head: "h", method: "merge" })]), []);
});

test("a rule that already ran is not planned again, and every kind is named in the list", () => {
  assert.deepEqual(plan([ev("pr.conflict", { role: "author", head: "h" })], null, ["news.turn/turn"]), []);
  assert.equal(new Set(COVEY_EVENT_KINDS).size, COVEY_EVENT_KINDS.length);
  for (const k of ["pr.opened", "pr.checks", "pr.ready", "pr.conflict", "pr.pushed", "pr.review", "pr.comment", "pr.merged", "pr.closed", "pr.mergeFailed",
    "review.signedOff", "review.changesRequested", "review.dropped", "watch.budgetSpent", "issue.taken", "timer.fired", "limit.hit", "limit.reset",
    "thread.done", "thread.failed", "thread.waiting", "thread.archived"]) assert.ok(COVEY_EVENT_KINDS.includes(k as CoveyEventKind), k);
});
