import { test } from "node:test";
import assert from "node:assert/strict";
import { describeRuleTest, parseRuleArgs } from "./rule.js";

test("covey rule test reads one event from a file and refuses what it cannot read", () => {
  const read = (p: string) => (p === "ok.json" ? '{"kind":"timer.fired","data":{"round":1}}' : p === "bad.json" ? "[1]" : "not json");
  assert.deepEqual(parseRuleArgs(["rule", "test", "ok.json"], read), { request: { event: { kind: "timer.fired", data: { round: 1 } } } });
  assert.ok("error" in parseRuleArgs(["rule", "test", "bad.json"], read));
  assert.ok("error" in parseRuleArgs(["rule", "test", "x.json"], read));
  assert.match((parseRuleArgs(["rule"], read) as { error: string }).error, /needs a word/);
  assert.match((parseRuleArgs(["rule", "test"], read) as { error: string }).error, /needs the file/);
});

test("the report says which rules match, what would run, and that nothing ran", () => {
  const lines = describeRuleTest({ event: { kind: "timer.fired", data: {} }, matched: [{ rule: "timer.log", source: "the extension filelog", actions: ["run ./log.sh"] }], plan: [{ rule: "timer.log", action: "run ./log.sh", events: 1 }], notInForce: [{ extension: "old", why: "it is suspended" }] });
  assert.ok(lines.some((l) => /matches timer\.log \(the extension filelog\): run \.\/log\.sh/.test(l)));
  assert.ok(lines.some((l) => /1\. run \.\/log\.sh/.test(l)));
  assert.ok(lines.some((l) => /not in force: the extension old/.test(l)));
  assert.equal(lines.at(-1), "nothing was run");
});
