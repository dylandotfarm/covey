import { test } from "node:test";
import assert from "node:assert/strict";
import { eventOf, pullLink } from "./eventsOf.js";
import type { WatchEvent } from "./integrate/index.js";

const links = [pullLink({ number: 9, url: "https://github.com/o/r/pull/9" })];
const of = (ev: WatchEvent, role: "author" | "reviewer" = "author") => eventOf("t1", role, ev, links);

test("each finding of a poll is one kind, with its data and the pull request's link", () => {
  const checks = of({ kind: "checks", ci: "failing", head: "abc", checks: [], failed: [{ name: "test" } as never], block: { code: "behind", why: "w" } as never });
  assert.deepEqual([checks.kind, checks.thread, checks.links], ["pr.checks", "t1", links]);
  assert.deepEqual(checks.data, { role: "author", ci: "failing", head: "abc", failed: ["test"], block: "behind" });
  assert.deepEqual(of({ kind: "conflict", head: "h" }).data, { role: "author", head: "h" });
  assert.deepEqual(of({ kind: "head", head: "h", was: "g" }, "reviewer"), { kind: "pr.pushed", thread: "t1", links, data: { role: "reviewer", head: "h", was: "g" } });
  assert.equal(of({ kind: "review", review: { id: "1", author: "a", state: "APPROVED", body: "b", submittedAt: null, url: null } }).kind, "pr.review");
  assert.equal(of({ kind: "comment", comment: { id: "1", author: "a", body: "b", createdAt: null, url: null, path: "f.ts", line: 3 } }).kind, "pr.comment");
  assert.deepEqual(of({ kind: "merged" }).data, { role: "author", by: null, method: null }, "a merge somebody else made names no method");
  assert.deepEqual(of({ kind: "merged", by: "covey", method: "squash" }).data, { role: "author", by: "covey", method: "squash" });
  assert.equal(of({ kind: "closed" }).kind, "pr.closed");
  assert.deepEqual(of({ kind: "mergeFailed", error: "no" }).data, { role: "author", error: "no" });
});

test("a pull request is a link in the one shape every forge gives", () => {
  assert.deepEqual(pullLink({ number: 251, url: "https://x/251" }), { kind: "pull", label: "#251", url: "https://x/251" });
});
