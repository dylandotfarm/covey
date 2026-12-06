/**
 * The sample extensions in `examples/extensions` are what the skill and
 * the docs point at, so it must stay a valid extension that prints valid rows,
 * and it must stay off until a person copies and approves it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readExtensionFiles, readManifest } from "./extensions.js";
import { readPanelOutput } from "./panelConfig.js";
import { readRules } from "./ruleConfig.js";

const dir = fileURLToPath(new URL("../../../examples/extensions/box-status", import.meta.url));

/**
 * A temporary directory of the test's own. The sample reads its failure flag from
 * `os.tmpdir()`, which follows `TMPDIR`. The shared `/tmp` flag belongs to a reader
 * who runs the sample: the test must not delete it, and must not fail because of it.
 */
function ownTmp(t: { after: (fn: () => void) => void }): NodeJS.ProcessEnv {
  const tmp = mkdtempSync(join(tmpdir(), "covey-box-status-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  return { ...process.env, TMPDIR: tmp };
}

test("the sample reads as an extension with one sidebar panel", () => {
  const read = readExtensionFiles(dir);
  assert.ok(!("error" in read), "error" in read ? read.error : "");
  const manifest = readManifest("box-status", (read as { files: Map<string, Buffer> }).files);
  assert.ok(!("error" in manifest), "error" in manifest ? manifest.error : "");
  const m = manifest as Exclude<typeof manifest, { error: string }>;
  assert.deepEqual(m.panels.map((p) => [p.id, p.place]), [["box", "sidebar"]]);
  assert.deepEqual(m.secrets, []);
  assert.deepEqual(m.actions.map((a) => a.id), ["box-load"]);
  assert.deepEqual(m.references.map((r) => r.prefix), ["BOX-"]);
  assert.equal(existsSync(join(dir, "README.md")), true);
});

test("the sample prints rows of every kind and every tone, and names no path of one machine", (t) => {
  const out = execFileSync(process.execPath, [join(dir, "panel.mjs")], { encoding: "utf8", env: ownTmp(t) });
  const answer = readPanelOutput(out);
  assert.ok(!("error" in answer), "error" in answer ? answer.error : "");
  const rows = (answer as { rows: { kind: string; tone?: string }[] }).rows;
  assert.deepEqual([...new Set(rows.map((r) => r.kind))].sort(), ["link", "meter", "status", "text"]);
  assert.deepEqual([...new Set(rows.filter((r) => r.tone).map((r) => r.tone))].sort(), ["error", "idle", "ok", "warn"]);
  const files = ["panel.mjs", "load.mjs", "covey-extension.json", "README.md"].map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  assert.doesNotMatch(files, /\/home\/|\/Users\//, "no path of one machine");
});

test("the sample action prints one line and takes no argument", () => {
  const out = execFileSync(process.execPath, [join(dir, "load.mjs")], { encoding: "utf8" });
  assert.match(out, /^load on .+: \d+\.\d\d \d+\.\d\d \d+\.\d\d\n$/);
});

test("the failure flag makes the sample fail with its reason on stderr", (t) => {
  const env = ownTmp(t);
  writeFileSync(join(env.TMPDIR!, "covey-box-status-fail"), "");
  const r = spawnSync(process.execPath, [join(dir, "panel.mjs")], { encoding: "utf8", env });
  assert.equal(r.status, 1);
  assert.match(r.stderr.split("\n")[0]!, /sample failure: remove .*covey-box-status-test-.*covey-box-status-fail to recover/);
  assert.equal(r.stdout, "");
});

// ---- the two `handles` samples (#313) ------------------------------------------

const examples = fileURLToPath(new URL("../../../examples/extensions/", import.meta.url));

for (const [name, script, ruleId, on] of [["merge-base", "merge-base.mjs", "behind.merge", "pr.checks"], ["review-pass", "review-pass.mjs", "review.unchanged", "pr.pushed"]] as const) {
  test(`the ${name} sample reads as an extension with one handles rule in the worktree, and names no path of one machine`, () => {
    const d = join(examples, name);
    const read = readExtensionFiles(d);
    assert.ok(!("error" in read), "error" in read ? read.error : "");
    const files = (read as { files: Map<string, Buffer> }).files;
    const manifest = readManifest(name, files);
    assert.ok(!("error" in manifest), "error" in manifest ? manifest.error : "");
    const raw = JSON.parse(readFileSync(join(d, "covey-extension.json"), "utf8")) as Record<string, unknown>;
    const rules = readRules(raw, files);
    assert.ok(Array.isArray(rules), JSON.stringify(rules));
    assert.deepEqual((rules as { id: string; on: string; do: { handles?: boolean; worktree?: boolean }[] }[]).map((r) => [r.id, r.on, r.do[0]!.handles, r.do[0]!.worktree]), [[ruleId, [on], true, true]]);
    assert.equal(existsSync(join(d, "README.md")), true);
    const text = [script, "covey-extension.json", "README.md"].map((f) => readFileSync(join(d, f), "utf8")).join("\n");
    assert.doesNotMatch(text, /\/home\/|\/Users\//, "no path of one machine");
  });
}

function gitIn(cwd: string, ...a: string[]): string { return execFileSync("git", a, { cwd, encoding: "utf8" }).trim(); }

/** A `covey` program that answers `covey decide` with one choice. */
function fakeCovey(dir: string, choice: string, sure = true): string {
  const bin = join(dir, "fake-covey.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
let input = ""; process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const req = JSON.parse(input);
  process.stdout.write(JSON.stringify({ model: "fake", threshold: 0.7, seen: req.state, answers: { action: { type: "choice", choice: ${JSON.stringify(choice)}, p: ${sure ? 0.9 : 0.6}, sure: ${sure} } } }) + "\\n");
});
`);
  chmodSync(bin, 0o755);
  return bin;
}

/** A remote, a worktree on `feature` with a commit, and a base that moved on. */
function behindRepo(t: { after: (fn: () => void) => void }, conflict = false) {
  const root = mkdtempSync(join(tmpdir(), "covey-merge-base-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git"), work = join(root, "work"), other = join(root, "other");
  gitIn(root, "init", "--bare", "-q", "-b", "main", remote);
  for (const d of [work, other]) {
    gitIn(root, "clone", "-q", remote, d);
    gitIn(d, "config", "user.name", "t"); gitIn(d, "config", "user.email", "t@t");
    if (d === work) {
      writeFileSync(join(work, "a.txt"), "1\n");
      gitIn(work, "add", "."); gitIn(work, "commit", "-q", "-m", "first"); gitIn(work, "push", "-q", "origin", "HEAD:main");
      gitIn(work, "checkout", "-q", "-b", "feature");
      writeFileSync(join(work, conflict ? "a.txt" : "b.txt"), "mine\n");
      gitIn(work, "add", "."); gitIn(work, "commit", "-q", "-m", "mine"); gitIn(work, "push", "-q", "origin", "feature");
    }
  }
  gitIn(other, "pull", "-q", "origin", "main");
  writeFileSync(join(other, "a.txt"), "moved\n");
  gitIn(other, "commit", "-q", "-am", "base moved"); gitIn(other, "push", "-q", "origin", "HEAD:main");
  return { root, work, remote };
}

function runSample(name: string, script: string, cwd: string, env: Record<string, string>, event: unknown): { status: number | null; last: Record<string, unknown> } {
  const r = spawnSync(process.execPath, [join(examples, name, script)], { cwd, encoding: "utf8", input: JSON.stringify(event), env: { ...process.env, ...env } });
  const last = r.stdout.trim().split("\n").at(-1) ?? "";
  return { status: r.status, last: JSON.parse(last) as Record<string, unknown> };
}

test("the merge-base sample merges a clean base on a sure do, asks covey to push, and never pushes itself", (t) => {
  const { root, work, remote } = behindRepo(t);
  const before = gitIn(remote, "rev-parse", "feature");
  const r = runSample("merge-base", "merge-base.mjs", work, { COVEY_BIN: fakeCovey(root, "do"), COVEY_BRANCH: "feature", COVEY_BASE: "main" }, { kind: "pr.checks", data: { ci: "passing", block: "behind" } });
  assert.equal(r.status, 0);
  assert.equal(r.last.handled, true);
  assert.equal(r.last.push, true);
  assert.match(String(r.last.note), /merged main into feature \(1 commit, the decision model answered do at 0\.90\)/);
  assert.equal(gitIn(work, "log", "-1", "--format=%P").split(" ").length, 2, "a merge commit is in the worktree");
  assert.equal(gitIn(remote, "rev-parse", "feature"), before, "the sample pushed nothing");
});

test("the merge-base sample lets the turn go on a wake, on a doubt, and on a conflict, and leaves the worktree as it was", (t) => {
  for (const [choice, sure, conflict, why] of [["wake", true, false, /answered wake/], ["do", false, false, /was not sure \(0\.60 for do/], ["do", true, true, /the merge would conflict/]] as const) {
    const { root, work } = behindRepo(t, conflict);
    const head = gitIn(work, "rev-parse", "HEAD");
    const r = runSample("merge-base", "merge-base.mjs", work, { COVEY_BIN: fakeCovey(root, choice, sure), COVEY_BRANCH: "feature", COVEY_BASE: "main" }, { kind: "pr.checks", data: { ci: "passing", block: "behind" } });
    assert.equal(r.last.handled, false);
    assert.match(String(r.last.turn), why);
    assert.equal(r.last.push, undefined);
    assert.equal(gitIn(work, "rev-parse", "HEAD"), head, "the worktree did not move");
  }
});

test("the merge-base sample refuses the base branch as the thread's branch", (t) => {
  const { root, work } = behindRepo(t);
  const r = runSample("merge-base", "merge-base.mjs", work, { COVEY_BIN: fakeCovey(root, "do"), COVEY_BRANCH: "main", COVEY_BASE: "main" }, { kind: "pr.checks", data: {} });
  assert.equal(r.last.handled, false);
  assert.match(String(r.last.turn), /the branch is the base branch/);
});

test("the review-pass sample skips a push that left the diff as it was, and wakes on one that changed it", (t) => {
  const { root, work } = behindRepo(t);
  const was = gitIn(work, "rev-parse", "HEAD");
  gitIn(work, "fetch", "-q", "origin");
  gitIn(work, "merge", "-q", "--no-edit", "origin/main");
  gitIn(work, "push", "-q", "origin", "HEAD:feature");
  const merged = gitIn(work, "rev-parse", "HEAD");
  const env = { COVEY_BIN: fakeCovey(root, "skip"), COVEY_BRANCH: "feature", COVEY_BASE: "main" };
  const skip = runSample("review-pass", "review-pass.mjs", work, env, { kind: "pr.pushed", data: { role: "reviewer", was, head: merged } });
  assert.equal(skip.last.handled, true, JSON.stringify(skip.last));
  assert.equal(skip.last.push, undefined, "it never asks for a push");
  writeFileSync(join(work, "c.txt"), "new\n");
  gitIn(work, "add", "."); gitIn(work, "commit", "-q", "-m", "a real change"); gitIn(work, "push", "-q", "origin", "HEAD:feature");
  const wake = runSample("review-pass", "review-pass.mjs", work, env, { kind: "pr.pushed", data: { role: "reviewer", was: merged, head: gitIn(work, "rev-parse", "HEAD") } });
  assert.equal(wake.last.handled, false);
  assert.equal(wake.last.turn, undefined, "the model was not asked, so the turn needs no line");
});
