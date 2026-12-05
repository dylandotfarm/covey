/** Rules in config (#251, step 4): reading, refusing and merging. Pure. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeRules, readRules, timeoutMs } from "./ruleConfig.js";
import { DEFAULT_RULES, planBatch, type Rule } from "./rules.js";

const files = (o: Record<string, string> = {}) => new Map(Object.entries(o).map(([k, v]) => [k, Buffer.from(v)]));
const err = (r: Rule[] | { error: string }) => ("error" in r ? r.error : "ok");

test("a rule is checked field by field, and a wrong one names the rule", () => {
  assert.match(err(readRules({ rules: [{ id: "x", on: "nope", do: ["note"] }] }, files())), /rule x needs "on"/);
  assert.match(err(readRules({ rules: [{ id: "x", on: "timer.fired", do: [] }] }, files())), /rule x needs "do"/);
  assert.match(err(readRules({ rules: [{ id: "x", on: "timer.fired", do: ["email"] }] }, files())), /names the action "email"/);
  assert.match(err(readRules({ rules: [{ id: "x", on: "timer.fired", match: { a: { b: 1 } }, do: ["note"] }] }, files())), /no expression language/);
  assert.match(err(readRules({ rules: [{ id: "x", on: "timer.fired", do: [{ run: ["./nope.sh"] }] }] }, files())), /names \.\/nope\.sh, and the extension holds no such file/);
  assert.match(err(readRules({ rules: [{ id: "x", on: "timer.fired", do: [{ run: ["./a"], timeout: "2h" }] }] }, files({ a: "" }))), /timeout/);
  assert.match(err(readRules({ rules: [{ id: "x", on: "timer.fired", do: ["note"] }, { id: "x", off: true }] }, files())), /written twice/);
  assert.match(err(readRules({ rules: [{ id: "x", off: true, do: ["note"] }] }, files())), /switched off and says more/);
});

test("every rule the review gate needs is refused, off or replaced", () => {
  for (const r of DEFAULT_RULES.filter((x) => x.locked)) {
    assert.match(err(readRules({ rules: [{ id: r.id, off: true }] }, files())), new RegExp(`the review gate needs ${r.id.replace(/\./g, "\\.")}`));
  }
  assert.ok(DEFAULT_RULES.some((r) => r.id === "reviewer.pushed.turn" && r.locked));
  assert.equal(err(readRules({ rules: [{ id: "merged.archive", off: true }] }, files())), "ok", "a rule the gate does not need may be switched off");
});

test("rules are read from rules.json as well as the manifest", () => {
  const r = readRules({}, files({ "rules.json": JSON.stringify({ rules: [{ id: "a", on: "pr.merged", role: "author", do: ["note"] }] }) }));
  assert.ok(!("error" in r) && r[0]!.match!.role === "author");
});

test("the narrowest scope wins for each id, an off keeps the other rules, and a new id goes last", () => {
  const rule = (id: string, extra: Partial<Rule> = {}): Rule => ({ id, on: "timer.fired", do: ["note"], ...extra });
  const t = mergeRules(DEFAULT_RULES, [
    { extension: "p", hash: "h", rank: 3, rules: [{ id: "merged.archive", on: [], do: [], off: true }, rule("mine")] },
    { extension: "c", hash: "h", rank: 1, rules: [rule("timer.turn", { do: ["archive"] }), rule("mine", { do: ["turn"] })] },
  ]);
  assert.equal(t.length, DEFAULT_RULES.length + 1);
  assert.equal(t.find((r) => r.id === "merged.archive")!.off, true);
  assert.deepEqual(t.find((r) => r.id === "timer.turn")!.do, ["archive"]);
  assert.deepEqual(t.find((r) => r.id === "mine")!.do, ["note"], "the project's rule wins over covey's");
  assert.equal(t.find((r) => r.id === "mine")!.source!.extension, "p");
  assert.equal(t.at(-1)!.id, "mine");
});

test("a run action is planned with its own key, and two rules that want a turn make one", () => {
  const ev = (kind: string, data: object) => ({ id: kind, kind, thread: "t", cause: null, data }) as never;
  const rules: Rule[] = [
    { id: "a", on: "pr.comment", do: ["turn"] },
    { id: "b", on: "pr.pushed", do: ["turn", { run: ["./x"] }, { run: ["./y"] }] },
  ];
  const plan = planBatch(rules, [ev("pr.comment", {}), ev("pr.pushed", {})], new Set());
  assert.deepEqual(plan.map((p) => p.key), ["a/turn", "b/run:1", "b/run:2"]);
  assert.equal(plan[0]!.events.length, 2);
  assert.equal(planBatch(rules, [ev("pr.pushed", {})], new Set(["b/run:1"])).length, 2);
});

test("a time limit reads seconds and minutes", () => {
  assert.equal(timeoutMs("30s"), 30_000);
  assert.equal(timeoutMs("2m"), 120_000);
  assert.equal(timeoutMs("2h"), null);
  assert.equal(timeoutMs(30), null);
});

test("a config rule cannot be exclusive, which would drop the rules the review gate needs", () => {
  assert.match(err(readRules({ rules: [{ id: "x", on: "pr.opened", do: ["note"], exclusive: true }] }, files())), /exclusive/);
});
