/**
 * The `claude` picker's words.
 *
 * Every client reads this one list, so what it says is tested here. The rules
 * worth holding: a machine with no `claude` says so and names the fix, the
 * default is never offered twice, and the update row is always there.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ClaudeInstall } from "@covey/protocol";
import { CLAUDE_UPDATE, claudeChoices, claudeNotice, claudeValue, claudeValueLabel } from "./claudeVersions.js";

function install(over: Partial<ClaudeInstall> = {}): ClaudeInstall {
  return {
    version: "2.1.300",
    path: "/home/u/.local/bin/claude",
    chosen: false,
    tested: "2.1.280",
    found: [
      { path: "/home/u/.local/bin/claude", version: "2.1.300" },
      { path: "/usr/local/bin/claude", version: "2.1.250" },
    ],
    ...over,
  };
}

test("the row says the version and the path, or that there is none", () => {
  assert.equal(claudeValueLabel(install()), "2.1.300 (/home/u/.local/bin/claude)");
  assert.equal(claudeValueLabel(install({ path: null, version: null })), "none on this machine");
  assert.equal(claudeValueLabel(undefined), "unknown");
});

test("a machine with no claude names the fix", () => {
  const none = install({ path: null, version: null, found: [], reason: "There is no `claude` on this machine. Install …" });
  assert.match(claudeNotice(none)!, /no `claude`/);
  const rows = claudeChoices(none);
  assert.deepEqual(rows.map((r) => [r.id, r.pickable]), [["", false], [CLAUDE_UPDATE, false]]);
});

test("a version outside the tested range is the notice", () => {
  assert.equal(claudeNotice(install()), null);
  assert.equal(claudeNotice(install({ warning: "too old" })), "too old");
});

test("the default is first, is not offered twice, and the update is last", () => {
  const rows = claudeChoices(install());
  assert.deepEqual(rows.map((r) => r.id), ["", "/usr/local/bin/claude", CLAUDE_UPDATE]);
  assert.equal(rows[0]!.current, true);
  assert.match(rows[0]!.label, /2\.1\.300/);
});

test("a pick is marked current on its own row", () => {
  const rows = claudeChoices(install({ chosen: true, path: "/usr/local/bin/claude", version: "2.1.250" }));
  assert.deepEqual(rows.filter((r) => r.current).map((r) => r.id), ["/usr/local/bin/claude"]);
});

test("a pick that is also the first one found is one row", () => {
  const rows = claudeChoices(install({ chosen: true }));
  assert.deepEqual(rows.map((r) => r.id), ["", "/usr/local/bin/claude", CLAUDE_UPDATE]);
  assert.deepEqual(rows.filter((r) => r.current).map((r) => r.id), [""]);
});

test("before the list is read, the claude in force still has a row", () => {
  const { found: _f, ...bare } = install();
  assert.deepEqual(claudeChoices(bare).map((r) => r.id), ["", CLAUDE_UPDATE]);
  const picked = claudeChoices({ ...bare, chosen: true });
  assert.deepEqual(picked.filter((r) => r.current).map((r) => r.id), ["/home/u/.local/bin/claude"]);
});

test("the default row maps to null", () => {
  assert.equal(claudeValue(""), null);
  assert.equal(claudeValue("/usr/local/bin/claude"), "/usr/local/bin/claude");
});
