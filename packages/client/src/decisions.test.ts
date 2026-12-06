import { test } from "node:test";
import assert from "node:assert/strict";
import type { DecisionSettings } from "@covey/protocol";
import { decisionMissing, decisionRows, thresholdChoices } from "./decisions.js";

const d: DecisionSettings = { provider: "openrouter", baseUrl: "https://m.example", model: "small", secret: "MY_KEY", behind: false };

test("a machine with no record shows every row and says what is missing", () => {
  const rows = decisionRows(null, undefined);
  assert.deepEqual(rows.map((r) => r.id), ["provider", "baseUrl", "model", "secret", "key", "threshold", "behind", "reviewPass"]);
  assert.equal(rows.find((r) => r.id === "behind")!.value, "off");
  assert.equal(decisionMissing(null, undefined), "set the base URL");
});

test("the switch needs the URL, the model and the key, in that order", () => {
  assert.equal(decisionMissing({ ...d, model: "" }, true), "set the model");
  assert.equal(decisionMissing(d, false), "set the key (MY_KEY)");
  assert.equal(decisionMissing(d, true), null);
});

test("a row says whether the key is set and never what it is", () => {
  const rows = decisionRows(d, true);
  assert.equal(rows.find((r) => r.id === "key")!.value, "set");
  assert.equal(rows.find((r) => r.id === "provider")!.value, "OpenRouter (decisions)");
});

test("the threshold row says the number in force, and the default by name", () => {
  assert.equal(decisionRows(d, true).find((r) => r.id === "threshold")!.value, "0.70 (the default)");
  assert.equal(decisionRows({ ...d, threshold: 0.8 }, true).find((r) => r.id === "threshold")!.value, "0.80");
  const choices = thresholdChoices({ ...d, threshold: 0.8 });
  assert.deepEqual(choices.filter((c) => c.current).map((c) => c.id), ["0.8"]);
  assert.ok(choices.every((c) => Number(c.id) >= 0.5 && Number(c.id) <= 1));
  // A number set with the CLI that no client offers is still shown, and current.
  assert.deepEqual(thresholdChoices({ ...d, threshold: 0.72 }).filter((c) => c.current).map((c) => c.id), ["0.72"]);
});
