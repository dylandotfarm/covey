import { test } from "node:test";
import assert from "node:assert/strict";
import { runForgeTest } from "./forgeTest.js";
import type { Preset, RunCommand } from "./integrate/preset.js";
import { READ_VERBS, VERB_NAMES } from "./integrate/verbs.js";

const input = { cwd: "/w", branch: "covey/x", base: "main", pr: 7, issue: null };
const preset: Preset = { name: "mine", kind: "github" as const, source: "extension", verbs: Object.fromEntries(VERB_NAMES.filter((v) => v !== "upload").map((v) => [v, ["x", v]])), env: {} };

test("every read is tried with the thread's own facts, a write is never run, and one wrong answer names its field", async () => {
  const asked: string[] = [];
  const run: RunCommand = async (spec) => {
    const { verb } = JSON.parse(spec.stdin) as { verb: string };
    asked.push(verb);
    if (verb === "baseHead") return { stdout: JSON.stringify({ oid: 5, committedAt: "t" }), ms: 1 };
    return { stdout: "null", ms: 1 };
  };
  const r = await runForgeTest(preset, input, undefined, run);
  const row = (v: string) => r.rows.find((x) => x.verb === v)!;
  assert.equal(row("baseHead").status, "failed");
  assert.match(row("baseHead").detail, /answer\.oid: expected a string, got the number 5/);
  assert.equal(row("pullRequest").status, "ok");
  assert.equal(row("issue").status, "skipped", "no issue was taken: the verb is skipped, not passed");
  assert.match(row("issue").detail, /took no issue/);
  assert.deepEqual(asked.sort(), READ_VERBS.filter((v) => v !== "issue" && v !== "runIssue").sort());
  assert.equal(row("merge").mode, "write");
  assert.match(row("merge").detail, /never runs a write/);
  assert.match(row("upload").detail, /this forge has no `upload`/);
});

test("one verb runs with its arguments and its answer comes back; a write is refused by name", async () => {
  const run: RunCommand = async () => ({ stdout: JSON.stringify({ number: 3, title: "t", url: "u", state: "OPEN" }), ms: 1 });
  const r = await runForgeTest(preset, input, { verb: "issue", args: { number: 3 } }, run);
  assert.deepEqual(r.answer, { number: 3, title: "t", url: "u", state: "OPEN" });
  await assert.rejects(runForgeTest(preset, input, { verb: "merge" }, run), /merge writes.*never does/);
  await assert.rejects(runForgeTest(preset, input, { verb: "fetchAll" }, run), /not a forge verb/);
});

test("a preset that may not run fails every verb with its sentence", async () => {
  const r = await runForgeTest({ ...preset, refused: "suspended" }, input, undefined, async () => ({ stdout: "null", ms: 1 }));
  assert.equal(r.preset.refused, "suspended");
  assert.ok(r.rows.filter((x) => x.mode === "read" && x.status !== "skipped").every((x) => x.status === "failed" && /suspended/.test(x.detail)));
});
