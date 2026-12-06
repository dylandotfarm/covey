/**
 * The hint beside a row of the model picker. The descriptions here are the
 * real answer of `supportedModels` from Claude Code 2.1.337.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { modelHint } from "./app/models.js";

test("a row whose label is the version gets Claude Code's one line as its hint", () => {
  assert.equal(modelHint({ id: "opus", label: "Opus 5.5", description: "For complex work and everyday tasks" }), "For complex work and everyday tasks");
});

test("a row whose label is not the version gets the version as its hint", () => {
  assert.equal(modelHint({ id: "sonnet", label: "Sonnet", description: "Sonnet 5 · Efficient for routine tasks" }), "Sonnet 5");
});

test("a row with no description gets its id as its hint", () => {
  assert.equal(modelHint({ id: "claude-x", label: "X" }), "claude-x");
});
