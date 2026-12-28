import { test } from "node:test";
import assert from "node:assert/strict";
import type { SharedManifest } from "@covey/protocol";
import { conflictName, planShared } from "./sharedSync.js";

const side = (files: Record<string, string>, agreed: Record<string, string> = {}, skipped: string[] = []): SharedManifest => ({
  files: Object.entries(files).map(([path, hash]) => ({ path, hash, size: 1 })), agreed, state: "", skipped: skipped.map((path) => ({ path, why: "big" })),
});
const plan = (a: SharedManifest, b: SharedManifest) => planShared(a, b, "box").steps;

test("an edit goes to the side that did not change, and a delete follows only an unchanged file", () => {
  const was = { "a.md": "1" };
  assert.deepEqual(plan(side({ "a.md": "2" }, was), side({ "a.md": "1" }, was)), [{ kind: "send", path: "a.md", expect: "1" }]);
  assert.deepEqual(plan(side({ "a.md": "1" }, was), side({ "a.md": "2" }, was)), [{ kind: "take", path: "a.md", expect: "1" }]);
  assert.deepEqual(plan(side({}, was), side({ "a.md": "1" }, was)), [{ kind: "deleteThere", path: "a.md", expect: "1" }]);
  assert.deepEqual(plan(side({ "a.md": "1" }, was), side({}, was)), [{ kind: "deleteHere", path: "a.md", expect: "1" }]);
  // One side deleted it and the other changed it: the changed file stays.
  assert.deepEqual(plan(side({}, was), side({ "a.md": "2" }, was)), [{ kind: "take", path: "a.md", expect: null }]);
  assert.deepEqual(plan(side({ "a.md": "2" }, was), side({}, was)), [{ kind: "send", path: "a.md", expect: null }]);
});

test("a record that only one side holds deletes nothing", () => {
  assert.deepEqual(plan(side({ "a.md": "1" }, { "a.md": "1" }), side({})), [{ kind: "send", path: "a.md", expect: null }]);
  assert.deepEqual(plan(side({}, { "a.md": "1" }), side({ "a.md": "1" }, { "a.md": "0" })), [{ kind: "take", path: "a.md", expect: null }]);
});

test("a file that one side cannot carry is not a deleted file", () => {
  const was = { "big.bin": "1", "repo/x": "1" };
  const p = planShared(side({}, was, ["big.bin", "repo"]), side({ "big.bin": "1", "repo/x": "1" }, was), "box");
  assert.deepEqual(p.steps, []);
  assert.deepEqual(p.before, was, "and the record stays for the next sync");
});

test("two edits keep both versions, under a name that is free", () => {
  const steps = plan(side({ "n/a.md": "2", "n/a.from-box.md": "9" }), side({ "n/a.md": "3", "n/a.from-box.md": "9" }));
  assert.deepEqual(steps, [{ kind: "conflict", path: "n/a.md", here: "2", there: "3", copy: "n/a.from-box-2.md" }]);
  assert.equal(conflictName(".env", "Dylan's Mac", () => false), ".env.from-dylan-s-mac");
});
