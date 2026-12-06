/**
 * The name of a model, from the rows Claude Code gives. The descriptions here
 * are the real answer of `supportedModels` from Claude Code 2.1.337.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { modelVersion, type ModelChoice } from "@covey/protocol";

const OPUS: ModelChoice = { id: "opus", label: "Opus 5.5", resolved: "claude-opus-5-5", description: "For complex work and everyday tasks" };
const DEFAULT: ModelChoice = { id: "", label: "Default (recommended)", resolved: "claude-opus-5-5", description: "Opus 5.5 · Best for everyday, complex tasks" };

test("a row whose description has no version is named by its label, not by the description", () => {
  assert.equal(modelVersion(OPUS), "Opus 5.5");
});

test("a description with a version gives the version", () => {
  assert.equal(modelVersion(DEFAULT), "Opus 5.5");
  assert.equal(modelVersion({ id: "sonnet", label: "Sonnet", description: "Sonnet 5 · Efficient for routine tasks" }), "Sonnet 5");
});

test("the default row with no version in its description gives nothing, so the caller says where the model comes from", () => {
  assert.equal(modelVersion({ ...DEFAULT, description: "Best for everyday, complex tasks" }), "");
  assert.equal(modelVersion({ id: "", label: "Default (recommended)" }), "");
  assert.equal(modelVersion(undefined), "");
});
