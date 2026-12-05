import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecisionSettings } from "@covey/protocol";
import { attemptBehind } from "./behind.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
const cfg: DecisionSettings = { provider: "openai", baseUrl: "http://x", model: "m", secret: "K", behind: true };
const says = (action: string) => ((async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answers: { action: { type: "choice", choice: action, confidence: 0.95 } } }) } }] }))) as unknown as typeof fetch);

/** A remote with main, a clone on branch `feat`, and a second main commit pushed behind its back. */
function setup(conflict: boolean) {
  const root = mkdtempSync(join(tmpdir(), "behind-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const other = join(root, "other");
  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "clone", remote, work);
  writeFileSync(join(work, "a.txt"), "one\n");
  git(work, "add", "."); git(work, "commit", "-m", "first"); git(work, "push", "origin", "HEAD:main");
  git(work, "config", "user.name", "t"); git(work, "config", "user.email", "t@t");
  git(work, "checkout", "-b", "feat");
  writeFileSync(join(work, conflict ? "a.txt" : "b.txt"), "mine\n");
  git(work, "add", "."); git(work, "commit", "-m", "mine"); git(work, "push", "origin", "feat");
  git(root, "clone", remote, other);
  writeFileSync(join(other, "a.txt"), "theirs\n");
  git(other, "commit", "-am", "base moved"); git(other, "push", "origin", "main");
  return { work, remote };
}

test("a clean merge, with a yes, is merged and pushed to the branch and only the branch", async () => {
  const { work, remote } = setup(false);
  const mainBefore = git(remote, "rev-parse", "main");
  const out = await attemptBehind({ cwd: work, base: "main", branch: "feat", cfg, key: "k", ask: { fetch: says("do") } });
  assert.equal(out.kind, "merged", JSON.stringify(out));
  assert.equal(git(remote, "rev-parse", "main"), mainBefore, "the base did not move");
  assert.equal(git(remote, "rev-parse", "feat"), git(work, "rev-parse", "HEAD"), "the branch has the merge");
});

test("a no from the model leaves the worktree as it was", async () => {
  const { work } = setup(false);
  const head = git(work, "rev-parse", "HEAD");
  const out = await attemptBehind({ cwd: work, base: "main", branch: "feat", cfg, key: "k", ask: { fetch: says("wake") } });
  assert.equal(out.kind, "wake");
  assert.equal(git(work, "rev-parse", "HEAD"), head);
});

test("a conflict never reaches the model", async () => {
  const { work } = setup(true);
  let asked = false;
  const spy = (async () => { asked = true; return new Response("{}"); }) as unknown as typeof fetch;
  const out = await attemptBehind({ cwd: work, base: "main", branch: "feat", cfg, key: "k", ask: { fetch: spy } });
  assert.deepEqual(out, { kind: "wake", why: "the merge would conflict" });
  assert.equal(asked, false);
  assert.equal(git(work, "status", "--porcelain"), "");
});

test("a model that is down wakes the thread, and the base branch is refused outright", async () => {
  const { work } = setup(false);
  const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
  const out = await attemptBehind({ cwd: work, base: "main", branch: "feat", cfg, key: "k", ask: { fetch: down } });
  assert.equal(out.kind, "wake");
  const same = await attemptBehind({ cwd: work, base: "main", branch: "main", cfg, key: "k", ask: { fetch: says("do") } });
  assert.deepEqual(same, { kind: "wake", why: "the branch is the base branch" });
});

test("uncommitted work is the thread's, so the daemon does not touch it", async () => {
  const { work } = setup(false);
  writeFileSync(join(work, "b.txt"), "dirty\n");
  const out = await attemptBehind({ cwd: work, base: "main", branch: "feat", cfg, key: "k", ask: { fetch: says("do") } });
  assert.equal(out.kind, "wake");
});
