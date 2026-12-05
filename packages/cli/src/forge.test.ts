import { test } from "node:test";
import assert from "node:assert/strict";
import type { ForgeTestReport } from "@covey/protocol";
import { describeForgeReport, parseForgeArgs, runForge } from "./forge.js";
import type { Rpc } from "./loop.js";

const req = (argv: string[]) => (parseForgeArgs(argv) as { request: object }).request;
const err = (argv: string[]) => (parseForgeArgs(argv) as { error: string }).error;

test("covey forge test asks for every read, or for one", () => {
  assert.deepEqual(req(["forge", "test"]), {});
  assert.deepEqual(req(["forge", "test", "--verb", "issue", "--args", '{"number":12}', "--pr", "7", "--thread", "t", "--port", "3799"]), { verb: "issue", args: { number: 12 }, pr: 7 });
});

test("a spelling covey cannot read is a sentence", () => {
  assert.match(err(["forge"]), /needs a word after it: test/);
  assert.match(err(["forge", "merge"]), /does not know merge/);
  assert.match(err(["forge", "test", "--pr", "x"]), /needs a number/);
  assert.match(err(["forge", "test", "--args", "[1]"]), /one JSON object/);
  assert.match(err(["forge", "test", "--args", "{}"]), /add --verb/);
  assert.match(err(["forge", "test", "--nope"]), /does not know --nope/);
});

const report: ForgeTestReport = {
  preset: { name: "github", source: "built-in" },
  rows: [
    { verb: "pullRequest", mode: "read", status: "ok", detail: "{…}", ms: 12 },
    { verb: "issue", mode: "read", status: "failed", detail: "the forge verb `issue` of github failed: answer.number: expected a whole number, got the string \"x\"" },
    { verb: "merge", mode: "write", status: "skipped", detail: "the preset gives it; a test never runs a write" },
  ],
};

test("the report names the preset, each verb, the field that is wrong, and how many failed", () => {
  const text = describeForgeReport(report).join("\n");
  assert.match(text, /the built-in GitHub preset/);
  assert.match(text, /FAILED\s+issue.*answer\.number/);
  assert.match(text, /skipped merge\s+\(write\)/);
  assert.match(text, /1 verb failed/);
});

test("a failed verb makes the command fail, and a clean report makes it pass", async () => {
  const rpc = (r: ForgeTestReport): Rpc => ({ call: async (m: string) => (m === "forge.test" ? r : {}), close() {} }) as unknown as Rpc;
  assert.equal((await runForge({}, { threadId: "t", port: 1 }, async () => rpc(report))).ok, false);
  assert.equal((await runForge({}, { threadId: "t", port: 1 }, async () => rpc({ preset: report.preset, rows: [report.rows[0]!] }))).ok, true);
  assert.match((await runForge({}, { threadId: undefined, port: 1 })).lines[0]!, /speaks for a covey thread/);
});
