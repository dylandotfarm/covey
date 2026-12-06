import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecisionSettings } from "@covey/protocol";
import { attemptReviewPass } from "./reviewPass.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const cfg: DecisionSettings = { provider: "typesafe", baseUrl: "http://x", model: "m", secret: "K", behind: false, reviewPass: true };
const says = (choice: string, calls: { n: number } = { n: 0 }) => ((async () => {
  calls.n++;
  return new Response(JSON.stringify({ answers: { action: { type: "choice", choice, confidence: 0.95 } } }));
}) as unknown as typeof fetch);

/**
 * A remote with `main` and `feat`, a reviewer clone that has read `feat`, and an
 * author clone. Returns what is needed to push as the author.
 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "reviewpass-"));
  const remote = join(root, "remote.git");
  const author = join(root, "author");
  const reviewer = join(root, "reviewer");
  const ident = (d: string) => { git(d, "config", "user.name", "t"); git(d, "config", "user.email", "t@t"); };
  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "clone", remote, author); ident(author);
  writeFileSync(join(author, "a.txt"), "1\n");
  git(author, "add", "."); git(author, "commit", "-m", "first"); git(author, "push", "origin", "HEAD:main");
  git(author, "checkout", "-b", "feat");
  writeFileSync(join(author, "b.txt"), "change\n");
  git(author, "add", "."); git(author, "commit", "-m", "the change"); git(author, "push", "origin", "feat");
  const was = git(author, "rev-parse", "HEAD");
  git(root, "clone", remote, reviewer); ident(reviewer);
  // The base moves on, and the author merges it in.
  const other = join(root, "other");
  git(root, "clone", remote, other); ident(other);
  writeFileSync(join(other, "a.txt"), "moved\n");
  git(other, "commit", "-am", "base moved"); git(other, "push", "origin", "main");
  return { root, remote, author, reviewer, other, was, push: () => { git(author, "push", "origin", "feat"); return git(author, "rev-parse", "HEAD"); } };
}

test("a merge of the base into the branch leaves the diff as it was: the reviewer is not woken", async () => {
  const s = setup();
  git(s.author, "fetch", "-q", "origin"); git(s.author, "merge", "-q", "--no-edit", "origin/main");
  const head = s.push();
  const calls = { n: 0 };
  const out = await attemptReviewPass({ cwd: s.reviewer, base: "main", branch: "feat", was: s.was, head, cfg, key: "k", ask: { fetch: says("skip", calls) } });
  assert.equal(out.kind, "skip");
  assert.equal(calls.n, 1, "the model was asked once");
});

test("a push that changes the diff wakes the reviewer, and the model is not asked", async () => {
  const s = setup();
  writeFileSync(join(s.author, "b.txt"), "changed again\n");
  git(s.author, "commit", "-qam", "the fix");
  const head = s.push();
  const calls = { n: 0 };
  const out = await attemptReviewPass({ cwd: s.reviewer, base: "main", branch: "feat", was: s.was, head, cfg, key: "k", ask: { fetch: says("skip", calls) } });
  assert.deepEqual(out, { kind: "wake", why: "the diff of the pull request changed", asked: false });
  assert.equal(calls.n, 0);
});

test("a wake from the model, and a model that is down, send the turn and say they asked", async () => {
  const s = setup();
  git(s.author, "fetch", "-q", "origin"); git(s.author, "merge", "-q", "--no-edit", "origin/main");
  const head = s.push();
  const a = await attemptReviewPass({ cwd: s.reviewer, base: "main", branch: "feat", was: s.was, head, cfg, key: "k", ask: { fetch: says("wake") } });
  assert.equal(a.kind === "wake" && a.asked, true);
  assert.match(a.kind === "wake" ? a.why : "", /^it asked for a read \(/);
  const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
  const b = await attemptReviewPass({ cwd: s.reviewer, base: "main", branch: "feat", was: s.was, head, cfg, key: "k", ask: { fetch: down } });
  assert.equal(b.kind, "wake");
  assert.equal(b.kind === "wake" && b.asked, true);
});

test("a commit the repository does not hold means the branch was rewritten: wake", async () => {
  const s = setup();
  const out = await attemptReviewPass({ cwd: s.reviewer, base: "main", branch: "feat", was: "0".repeat(40), head: s.was, cfg, key: "k", ask: { fetch: says("skip") } });
  assert.equal(out.kind, "wake");
  assert.equal(out.kind === "wake" && out.asked, false);
});

test("a branch name git could read as an option is refused", async () => {
  const s = setup();
  const out = await attemptReviewPass({ cwd: s.reviewer, base: "main", branch: "--upload-pack=x", was: s.was, head: s.was, cfg, key: "k", ask: { fetch: says("skip") } });
  assert.equal(out.kind, "wake");
});
