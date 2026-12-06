/**
 * The built-in local preset: a forge made of `git` alone. These tests run the
 * real script through the real runner against a scratch repository whose
 * `origin` is a path on a disk. Nothing here reaches a network.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinPreset } from "./builtin.js";
import { forgeKind, isPathRemote } from "./forge.js";
import { presetForge } from "./preset.js";
import { VERB_NAMES } from "./verbs.js";

const root = mkdtempSync(join(tmpdir(), "covey-local-forge-"));
after(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** A remote, and a clone of it on a feature branch with the commits the test asks for. */
function repo(name: string): { origin: string; work: string } {
  const origin = join(root, `${name}.git`);
  const seed = join(root, `${name}-seed`);
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, seed);
  writeFileSync(join(seed, "a.txt"), "a\n");
  git(seed, "add", "."); git(seed, "commit", "--quiet", "-m", "first"); git(seed, "push", "--quiet", "origin", "HEAD:main");
  const work = join(root, `${name}-work`);
  git(root, "clone", "--quiet", origin, work);
  return { origin, work };
}

test("the local preset gives the verbs of a forge with no issues and no uploads, and names itself local", () => {
  const preset = builtinPreset("local");
  assert.equal(preset.kind, "local");
  assert.equal(preset.source, "built-in");
  const missing = VERB_NAMES.filter((v) => !preset.verbs[v]);
  assert.deepEqual(missing.sort(), ["runIssue", "upload"]);
});

test("a remote that is a path has the local forge, and a remote on a host has GitHub", () => {
  for (const url of ["/srv/r.git", "../r", "~/r", "file:///srv/r", "C:\\r"]) assert.ok(isPathRemote(url), url);
  for (const url of ["https://github.com/o/r.git", "git@github.com:o/r.git", "ssh://git@host.example/o/r", undefined]) assert.ok(!isPathRemote(url), String(url));
  assert.equal(forgeKind({ kind: "clone", remoteUrl: "/tmp/x.git", repositoryIdentity: null }), "local");
  assert.equal(forgeKind({ kind: "clone", remoteUrl: "https://github.com/o/r.git", repositoryIdentity: "github.com/o/r" }), "github");
  assert.equal(forgeKind({ kind: "local", repositoryIdentity: null }), "github", "a local project has no forge at all, and never reaches this question");
});

test("a pull request for a branch with no commit is refused, and one with a commit is opened, read, reviewed and merged", async () => {
  const { work, origin } = repo("loop");
  git(work, "switch", "--quiet", "-c", "covey/x");
  const forge = presetForge({ cwd: work, allowCreate: true, allowComment: true, allowMerge: true }, builtinPreset("local"));

  await assert.rejects(forge.createPullRequest!({ branch: "covey/x", base: "main", title: "T", body: "B", draft: false }), /has no commit that main lacks/);

  writeFileSync(join(work, "b.txt"), "b\n");
  git(work, "add", "."); git(work, "commit", "--quiet", "-m", "change");
  const opened = await forge.createPullRequest!({ branch: "covey/x", base: "main", title: "T", body: "B", draft: false });
  assert.deepEqual(opened, { number: 1, url: "local://pull/1" });

  const pr = (await forge.pullRequest("covey/x"))!;
  assert.equal(pr.state, "OPEN");
  assert.equal(pr.mergeable, "MERGEABLE");
  assert.deepEqual(pr.checks, [], "git runs no test, so the preset invents no check");
  assert.deepEqual(pr.files, ["b.txt"]);

  await forge.commentPullRequest!(1, "looks fine");
  assert.equal((await forge.pullRequestByNumber(1))!.comments.length, 1);

  await forge.mergePullRequest!(1, "merge");
  assert.equal((await forge.pullRequestByNumber(1))!.state, "MERGED");
  const landed = execFileSync("git", ["show", "main:b.txt"], { cwd: origin, encoding: "utf8" });
  assert.equal(landed, "b\n", "the merge reached the base branch of the remote");
  assert.match(git(origin, "log", "-1", "--format=%s", "main"), /^Merge pull request #1 from covey\/x/);
});

test("the head of a pull request is what was pushed, so a commit never pushed is never read or merged", async () => {
  const { work, origin } = repo("unpushed");
  git(work, "switch", "--quiet", "-c", "covey/y");
  writeFileSync(join(work, "b.txt"), "b\n");
  git(work, "add", "."); git(work, "commit", "--quiet", "-m", "pushed");
  const forge = presetForge({ cwd: work, allowCreate: true, allowMerge: true }, builtinPreset("local"));
  await forge.createPullRequest!({ branch: "covey/y", base: "main", title: "T", body: "B", draft: false });
  const pushed = git(work, "rev-parse", "HEAD");

  writeFileSync(join(work, "c.txt"), "never pushed\n");
  git(work, "add", "."); git(work, "commit", "--quiet", "-m", "local only");
  const pr = (await forge.pullRequestByNumber(1))!;
  assert.equal(pr.headRefOid, pushed, "the reviewer reads the pushed branch, and so does the forge");
  assert.deepEqual(pr.files, ["b.txt"]);

  await forge.mergePullRequest!(1, "merge");
  assert.equal(execFileSync("git", ["show", "main:b.txt"], { cwd: origin, encoding: "utf8" }), "b\n");
  assert.throws(() => execFileSync("git", ["show", "main:c.txt"], { cwd: origin, stdio: "pipe" }), "a commit nobody pushed is not merged");
});

test("a lock left by a command that was killed does not stop the next write", async () => {
  const { work } = repo("stale");
  git(work, "switch", "--quiet", "-c", "covey/z");
  writeFileSync(join(work, "b.txt"), "b\n");
  git(work, "add", "."); git(work, "commit", "--quiet", "-m", "change");
  const forge = presetForge({ cwd: work, allowCreate: true, allowComment: true }, builtinPreset("local"));
  await forge.createPullRequest!({ branch: "covey/z", base: "main", title: "T", body: "B", draft: false });
  // The lock a merge leaves when the runner kills it at its time limit: the process it names is gone.
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  const lock = join(work, ".git", "covey-local", "lock");
  mkdirSync(lock);
  writeFileSync(join(lock, "pid"), String(dead));
  const started = Date.now();
  await forge.commentPullRequest!(1, "after the kill");
  assert.ok(Date.now() - started < 5_000, "the write does not wait out the lock of a process that is gone");
  assert.equal((await forge.pullRequestByNumber(1))!.comments.length, 1);
  assert.ok(!existsSync(lock), "the write gave its own lock back");

  // A command killed between the `mkdir` of the lock and the write of its pid leaves a lock with no name.
  mkdirSync(lock);
  utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  await forge.commentPullRequest!(1, "after a kill with no pid");
  assert.equal((await forge.pullRequestByNumber(1))!.comments.length, 2);
});

test("the manifest of the built-in preset names its kind and no verb it has not got", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../extensions/local/covey-extension.json", import.meta.url), "utf8")) as { forge: { kind: string; verbs: object } };
  assert.equal(manifest.forge.kind, "local");
  assert.ok(!("upload" in manifest.forge.verbs) && !("runIssue" in manifest.forge.verbs));
});
