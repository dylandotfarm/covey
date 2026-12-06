import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushBranch, readVerdict, safeBranch } from "./handlesRun.js";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

test("the last line is the verdict, and anything else is not handled", () => {
  assert.deepEqual(readVerdict('progress\n{"handled": true, "note": "merged main"}\n'), { handled: true, note: "merged main", turn: null, push: false, unread: null });
  assert.equal(readVerdict('{"handled": false, "turn": "the model said wake", "push": true}').turn, "the model said wake");
  assert.equal(readVerdict("").unread, "the command printed nothing");
  assert.equal(readVerdict("done").unread, "the last line of its output is not JSON");
  assert.equal(readVerdict("[1]").unread, "the last line of its output is not one JSON object");
  assert.equal(readVerdict('{"handled": "yes"}').handled, false);
  assert.equal(readVerdict('{"handled": true, "note": "a\\u001b[2Jb\\nc"}').note, "a [2Jb c", "a note is one line with no escape");
});

test("a branch name covey passes to git", () => {
  assert.equal(safeBranch("covey/abc-1"), true);
  for (const bad of ["-f", "a..b", "a b", "a;b", ""]) assert.equal(safeBranch(bad), false, bad);
});

/** A remote with main, and a clone on `feat` with one commit the remote lacks. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "handles-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "clone", remote, work);
  git(work, "config", "user.name", "t"); git(work, "config", "user.email", "t@t");
  writeFileSync(join(work, "a.txt"), "one\n");
  git(work, "add", "."); git(work, "commit", "-m", "first"); git(work, "push", "origin", "HEAD:main");
  git(work, "checkout", "-b", "feat");
  git(work, "push", "origin", "feat");
  const before = git(work, "rev-parse", "HEAD");
  writeFileSync(join(work, "b.txt"), "two\n");
  git(work, "add", "."); git(work, "commit", "-m", "second");
  return { root, remote, work, before };
}

test("covey pushes the thread's branch and only that branch", async () => {
  const r = repo();
  const main = git(r.remote, "rev-parse", "main");
  const out = await pushBranch(r.work, "feat", "main", r.before);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(git(r.remote, "rev-parse", "feat"), git(r.work, "rev-parse", "HEAD"));
  assert.equal(git(r.remote, "rev-parse", "main"), main, "the base did not move");
});

test("covey never pushes the base, nor a worktree on another branch", async () => {
  const r = repo();
  assert.deepEqual(await pushBranch(r.work, "main", "main", r.before), { ok: false, why: "the thread's branch is the base branch main, and covey never pushes the base", undone: false });
  assert.match((await pushBranch(r.work, "other", "main", r.before) as { why: string }).why, /not on other/);
  assert.equal(git(r.work, "rev-parse", "HEAD") !== r.before, true, "a refusal undoes nothing");
});

test("a push that fails undoes the command's commits with reset --keep", async () => {
  const r = repo();
  // The remote branch moved on, so the push is not a fast-forward.
  const other = join(r.root, "other");
  git(r.root, "clone", "-b", "feat", r.remote, other);
  writeFileSync(join(other, "c.txt"), "theirs\n");
  git(other, "add", "."); git(other, "commit", "-m", "theirs"); git(other, "push", "origin", "feat");
  writeFileSync(join(r.work, "a.txt"), "an edit nobody committed\n");
  const out = await pushBranch(r.work, "feat", "main", r.before);
  assert.equal(out.ok, false);
  assert.equal((out as { undone: boolean }).undone, true);
  assert.equal(git(r.work, "rev-parse", "HEAD"), r.before, "the commit is undone");
  assert.match(git(r.work, "status", "--porcelain"), /a\.txt/, "the edit stays");
});
