import { test } from "node:test";
import assert from "node:assert/strict";
import type { SetupRow } from "@covey/protocol";
import { describeSetup, parseSetupArgs, runSetup } from "./setup.js";
import type { Rpc } from "./loop.js";

const ROWS: SetupRow[] = [
  { id: "claude", label: "Claude Code", need: "required", ok: true, cause: null, detail: "logged in", command: null, hint: null },
  { id: "gh", label: "GitHub CLI", need: "recommended", ok: false, cause: "logged-out", detail: "not logged in", command: "gh auth login", hint: null },
];

test("covey setup takes no words", () => {
  assert.deepEqual(parseSetupArgs(["setup"]), { request: {} });
  assert.deepEqual(parseSetupArgs(["setup", "--port", "3799"]), { request: {} });
  assert.match((parseSetupArgs(["setup", "now"]) as { error: string }).error, /not now/);
});

test("the checklist prints one line per row, and says whose a login is", () => {
  const lines = describeSetup(ROWS);
  assert.equal(lines[0], "✓ Claude Code: logged in");
  assert.equal(lines[1], "✗ GitHub CLI (recommended): not logged in — !gh auth login");
  assert.match(lines.at(-1)!, /reader's to do/);
  assert.match(describeSetup([ROWS[0]!]).at(-1)!, /Nothing required or recommended is missing/);
});

test("covey setup asks the local daemon, and names an old one", async () => {
  const calls: string[] = [];
  const rpc = (answer: (m: string) => unknown): Rpc => ({ call: async (m) => { calls.push(m); return answer(m); }, close() {} });
  const ok = await runSetup({ port: 1 }, async () => rpc((m) => (m === "machine.setup" ? { rows: ROWS } : {})));
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, ["hello", "machine.setup"]);
  const old = await runSetup({ port: 1 }, async () => rpc((m) => { if (m === "machine.setup") throw new Error("unknown method machine.setup"); return {}; }));
  assert.equal(old.ok, false);
  assert.match(old.lines[0]!, /older than `covey setup`/);
  const none = await runSetup({ port: 9 }, async () => { throw new Error("connection refused"); });
  assert.match(none.lines[0]!, /no covey daemon answers on port 9/);
});
