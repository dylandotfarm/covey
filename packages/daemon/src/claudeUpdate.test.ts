/**
 * `claude update` from the control panel, against a `claude` that is a shell
 * script, so no test runs Claude Code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeUpdater } from "./claudeUpdate.js";

/** A `claude` whose `update` writes a new version, or fails. */
function fakeClaude(dir: string, opts: { fail?: boolean } = {}): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "claude");
  const state = join(dir, "version");
  writeFileSync(state, "2.1.280");
  writeFileSync(path, [
    "#!/bin/sh",
    `if [ "$1" = "--version" ]; then read v < ${state}; echo "$v (Claude Code)"; exit 0; fi`,
    opts.fail
      ? `if [ "$1" = "update" ]; then echo "Error: no network" >&2; exit 1; fi`
      : `if [ "$1" = "update" ]; then echo "Updated to 2.1.300"; echo 2.1.300 > ${state}; exit 0; fi`,
    "exit 2",
  ].join("\n") + "\n");
  chmodSync(path, 0o755);
  return path;
}

function withPath(t: { after(fn: () => void): void }, dir: string) {
  const prev = { PATH: process.env.PATH, COVEY_HOME: process.env.COVEY_HOME };
  process.env.PATH = dir;
  process.env.COVEY_HOME = join(dir, "covey-home");
  t.after(() => { for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v); });
}

test("an update runs claude update, then reads the new version, and asks for no restart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "covey-update-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const claude = fakeClaude(bin);
  withPath(t, bin);
  let done = 0;
  const run = await new ClaudeUpdater("m1", () => {}, () => { done++; }).runToCompletion();
  assert.equal(run.state, "succeeded", run.error ?? "");
  assert.equal(run.path, claude);
  assert.equal(run.version, "2.1.300");
  assert.deepEqual(run.steps.map((s) => [s.label, s.status]), [["update", "ok"], ["verify", "ok"]]);
  assert.match(run.steps[0]!.output, /Updated to 2\.1\.300/);
  assert.equal(done, 1, "the machine is told, so its clients hear the new version");
});

test("a failed update says what claude said", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "covey-update-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  fakeClaude(bin, { fail: true });
  withPath(t, bin);
  const run = await new ClaudeUpdater("m1", () => {}).runToCompletion();
  assert.equal(run.state, "failed");
  assert.equal(run.error, "Error: no network");
  assert.deepEqual(run.steps.map((s) => s.status), ["failed", "skipped"]);
});
