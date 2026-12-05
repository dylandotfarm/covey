import { test } from "node:test";
import assert from "node:assert/strict";
import { durationMs, isSourceKind, readPrintedEvent, readSourceOutput, readSources } from "./sourceConfig.js";
import { readRules } from "./ruleConfig.js";

const files = new Map([["sources/a.sh", Buffer.from("#!/bin/sh\n")]]);
const src = (o: Record<string, unknown>) => readSources([{ id: "a", run: ["./sources/a.sh"], every: "5m", ...o }], files);

test("a source needs an id, a run list that names real files, and an interval from a minute to a day", () => {
  assert.deepEqual(src({}), [{ id: "a", run: ["./sources/a.sh"], every: "5m", everyMs: 300_000, timeoutMs: 30_000, backfill: false }]);
  assert.match((src({ every: "30s" }) as { error: string }).error, /from 1m to 24h/);
  assert.match((src({ every: "2d" }) as { error: string }).error, /from 1m to 24h/);
  assert.match((src({ run: ["./nope.sh"] }) as { error: string }).error, /holds no such file/);
  assert.match((src({ run: [] }) as { error: string }).error, /list of strings/);
  assert.match((src({ backfill: "yes" }) as { error: string }).error, /true or false/);
  assert.match((src({ colour: 1 }) as { error: string }).error, /"colour" of the source a is not a field/);
  assert.match((readSources([{ id: "a", run: ["x"], every: "1m" }, { id: "a", run: ["x"], every: "1m" }], files) as { error: string }).error, /written twice/);
  assert.equal((src({ backfill: true, timeout: "2m" }) as { backfill: boolean; timeoutMs: number }[])[0]!.timeoutMs, 120_000);
});

test("durations", () => {
  assert.equal(durationMs("90s"), 90_000);
  assert.equal(durationMs("2h"), 7_200_000);
  assert.equal(durationMs("1.5h"), null);
  assert.equal(durationMs(5), null);
});

test("an event is checked field by field, and a wrong one is refused by name", () => {
  const ok = readPrintedEvent(0, { kind: "assigned", key: "ABC-7", links: [{ kind: "ticket", label: "ABC-7", url: "https://x.example/ABC-7" }], data: { brief: "go" } });
  assert.deepEqual(ok, { kind: "assigned", key: "ABC-7", links: [{ kind: "ticket", label: "ABC-7", url: "https://x.example/ABC-7" }], data: { brief: "go" } });
  for (const [bad, why] of [
    [{ kind: "x" }, /"key" is a string/], [{ key: "k" }, /"kind" is a name/], [{ kind: "a b", key: "k" }, /"kind" is a name/],
    [{ kind: "x", key: "k", id: "1" }, /"id" is not a field/], [{ kind: "x", key: "k", data: [] }, /"data" is one object/],
    [{ kind: "x", key: "k", links: [{ kind: "ticket", label: "a", url: "javascript:1" }] }, /http or https/],
    [{ kind: "x", key: "k", links: [{ kind: "nope", label: "a", url: "https://a.b" }] }, /"kind" of a link/],
    ["text", /not an object/],
  ] as [unknown, RegExp][]) assert.match(String(readPrintedEvent(3, bad)), why);
  assert.match(String(readPrintedEvent(3, { kind: "x" })), /^event 3:/);
});

test("the output must be a JSON array, and one wrong event refuses all of it", () => {
  assert.deepEqual(readSourceOutput("[]"), []);
  assert.match((readSourceOutput("nope") as { error: string }).error, /not JSON/);
  assert.match((readSourceOutput("{}") as { error: string }).error, /JSON array/);
  assert.match((readSourceOutput(JSON.stringify([{ kind: "a", key: "1" }, { kind: "b" }])) as { error: string }).error, /event 1/);
});

test("a source kind is <extension>.<kind>, and never begins with a word of covey's own", () => {
  assert.ok(isSourceKind("jira.assigned"));
  assert.ok(isSourceKind("files.new"));
  assert.ok(!isSourceKind("pr.mergd"));
  assert.ok(!isSourceKind("timer.fired2"));
  assert.ok(!isSourceKind("plain"));
  assert.ok(!isSourceKind(7));
});

test("a rule reads the newThread action, with the fields it has and no template", () => {
  const rules = (a: unknown) => readRules({ rules: [{ id: "r", on: "files.new", do: [a] }] }, new Map());
  assert.deepEqual(rules({ newThread: { project: " acme/api ", machine: "box" } }), [{ id: "r", on: ["files.new"], do: [{ newThread: { project: "acme/api", machine: "box" } }] }]);
  assert.match((rules({ newThread: {} }) as { error: string }).error, /names the project/);
  assert.match((rules({ newThread: { project: "p", brief: "do {{x}}" } }) as { error: string }).error, /there are no templates/);
  assert.match((rules({ newThread: { project: "p" }, run: ["x"] }) as { error: string }).error, /says more than/);
});
