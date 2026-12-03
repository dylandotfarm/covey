/**
 * How covey finds the `claude` it runs, and what it says about its version.
 *
 * Every `claude` here is a shell script in a temporary directory, so no test
 * runs Claude Code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { NO_CLAUDE, claudeBinaries, testedVersion, wellKnownPlaces, findClaudes, parseVersion, resolveClaude, versionWarning } from "./claudeBinary.js";

function fakeClaude(dir: string, version: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "claude");
  writeFileSync(path, `#!/bin/sh\necho "${version} (Claude Code)"\n`);
  chmodSync(path, 0o755);
  return path;
}

function scratch(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "covey-claude-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("the PATH comes first, then the installer's places, and one file is one entry", (t) => {
  const root = scratch(t);
  const home = join(root, "home");
  const a = fakeClaude(join(root, "a"), "2.1.300");
  const native = fakeClaude(join(home, ".local", "bin"), "2.1.301");
  // A second name for the native install, as a package manager's shim is.
  mkdirSync(join(root, "b"));
  symlinkSync(native, join(root, "b", "claude"));
  const env = { PATH: [join(root, "empty"), join(root, "a"), join(root, "b"), "relative/dir"].join(":") };
  // Only the places under `home`: the test machine may hold a real claude in
  // /usr/local/bin.
  const places = wellKnownPlaces(home).filter((p) => p.startsWith(root));
  assert.deepEqual(findClaudes(env, places), [a, join(root, "b", "claude")]);
  assert.deepEqual(findClaudes({ PATH: "" }, places), [native], "a short service PATH still finds the native install");
});

test("a file that cannot run is not a claude", (t) => {
  const root = scratch(t);
  mkdirSync(join(root, "x"));
  writeFileSync(join(root, "x", "claude"), "not executable");
  assert.deepEqual(findClaudes({ PATH: join(root, "x") }, []), []);
});

test("no claude names the installer and !claude /login", () => {
  const r = resolveClaude(null, () => []);
  assert.equal(r.path, null);
  assert.equal(r.reason, NO_CLAUDE);
  assert.match(NO_CLAUDE, /install\.sh/);
  assert.match(NO_CLAUDE, /!claude \/login/);
});

test("a pick that is gone falls back to the first one found, and says so", (t) => {
  const root = scratch(t);
  const a = fakeClaude(join(root, "a"), "2.1.300");
  assert.deepEqual(resolveClaude(a, () => []), { path: a });
  const gone = join(root, "gone", "claude");
  const r = resolveClaude(gone, () => [a]);
  assert.equal(r.path, a);
  assert.match(r.reason!, /is not there/);
  assert.equal(resolveClaude(gone, () => []).path, null);
});

test("each claude reports its version", async (t) => {
  const root = scratch(t);
  const a = fakeClaude(join(root, "a"), "2.1.300");
  assert.deepEqual(await claudeBinaries([a, join(root, "missing")]), [
    { path: a, version: "2.1.300" },
    { path: join(root, "missing"), version: null },
  ]);
  assert.equal(parseVersion("2.1.300 (Claude Code)\n"), "2.1.300");
  assert.equal(parseVersion("nonsense"), null);
});

test("the SDK names the Claude Code it was tested with", () => {
  assert.match(testedVersion() ?? "", /^\d+\.\d+\.\d+$/);
});

test("the version is warned about outside the range the SDK was tested with", () => {
  assert.equal(versionWarning("2.1.280", "2.1.280"), null);
  assert.equal(versionWarning("2.1.400", "2.1.280"), null, "a later patch is what claude update gives");
  assert.match(versionWarning("2.1.200", "2.1.280")!, /older than the 2\.1\.280/);
  assert.match(versionWarning("2.2.0", "2.1.280")!, /outside the 2\.1\.x line/);
  assert.match(versionWarning("3.0.0", "2.1.280")!, /outside/);
  assert.equal(versionWarning(null, "2.1.280"), null);
  assert.equal(versionWarning("2.1.280", null), null);
});

test("a machine with no claude gets a query that fails when it is read, not at the call", async (t) => {
  const root = scratch(t);
  const prev = { PATH: process.env.PATH, HOME: process.env.HOME, COVEY_HOME: process.env.COVEY_HOME };
  process.env.PATH = join(root, "empty");
  process.env.HOME = join(root, "home");
  process.env.COVEY_HOME = join(root, "covey");
  t.after(() => { for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v); });
  const { query, currentClaude } = await import("./sdk.js");
  if (currentClaude().path) return t.skip("this machine has a claude in a system directory");
  let q: Query | null = null;
  assert.doesNotThrow(() => { q = query({ prompt: "hi", options: {} }); });
  await assert.rejects(async () => { for await (const _ of q!) { /* nothing */ } }, /no `claude` on this machine/);
  await assert.rejects(q!.supportedModels(), /no `claude`/);
  assert.equal((q as unknown as { then?: unknown }).then, undefined, "an await of it does not hang");
});
