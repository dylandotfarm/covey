/**
 * The name of a model, from the rows Claude Code gives. The descriptions here
 * are the real answer of `supportedModels` from Claude Code 2.1.337.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultModelName, modelVersion, type ModelChoice } from "@covey/protocol";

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

test("Claude Code's default is named by the row it resolves to (#325)", () => {
  const models: ModelChoice[] = [
    { id: "opus", label: "Opus 5.5", resolved: "claude-opus-5-5", description: "For complex work and everyday tasks" },
    { id: "haiku", label: "Haiku 5.5", resolved: "claude-haiku-5-5", description: "Fastest for quick answers" },
  ];
  // The text one version of Claude Code wrote, which read as a label in a title.
  const odd: ModelChoice = { id: "", label: "Default (recommended)", resolved: "claude-opus-5-5", description: "Use the default model (currently Opus 5.5) · Best for everyday tasks" };
  assert.equal(defaultModelName(odd, models), "Opus 5.5");
  // No row resolves to it: the words in brackets name it.
  assert.equal(defaultModelName({ ...odd, resolved: "claude-opus-6" }, models), "Opus 5.5");
  // The usual text, with no list to read.
  assert.equal(defaultModelName({ id: "", label: "Default (recommended)", description: "Opus 5.5 · Best for everyday, complex tasks" }, []), "Opus 5.5");
  assert.equal(defaultModelName(undefined, models), "");
});
