import { test } from "node:test";
import assert from "node:assert/strict";
import type { Rpc } from "./loop.js";
import { describeSync, parseSyncArgs, runSync } from "./sync.js";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const box = { machineId: "m-box", name: "box", syncedAt: "2026-12-28T11:59:50Z", threads: 12, behind: 0, error: null };

test("covey sync reads the copies, and forget names one machine", () => {
  assert.deepEqual(parseSyncArgs(["sync", "--port", "3799"]), { request: { verb: "status" } });
  assert.deepEqual(parseSyncArgs(["sync", "forget", "box"]), { request: { verb: "forget", machine: "box" } });
  assert.match((parseSyncArgs(["sync", "forget"]) as { error: string }).error, /needs the name/);
  assert.match((parseSyncArgs(["sync", "now"]) as { error: string }).error, /does not know now/);
});

test("a line says how new a copy is, what is missing, and why a try failed", () => {
  assert.deepEqual(describeSync({ enabled: true, sources: [box] }, NOW), ["box              12 conversations, complete, read 10s ago"]);
  assert.match(describeSync({ enabled: true, sources: [{ ...box, behind: 3, error: "connection refused" }] }, NOW)[0]!, /3 still to read, read 10s ago\. The last try failed: connection refused/);
  assert.match(describeSync({ enabled: true, sources: [] }, NOW)[0]!, /no machine is copied yet/);
  assert.match(describeSync({ enabled: false, sources: [] }, NOW)[0]!, /setting .* is off/);
});

test("forget sends the id of the machine, and refuses a name it does not hold", async () => {
  const calls: [string, unknown][] = [];
  const connect = async (): Promise<Rpc> => ({ call: async (m, p) => { calls.push([m, p]); return m === "copy.status" ? { enabled: true, sources: [box] } : null; }, close() {} });
  assert.equal((await runSync({ verb: "forget", machine: "box" }, { threadId: undefined, port: 1 }, connect)).ok, true);
  assert.deepEqual(calls.at(-1), ["copy.forget", { machineId: "m-box" }]);
  const no = await runSync({ verb: "forget", machine: "pi" }, { threadId: undefined, port: 1 }, connect);
  assert.deepEqual(no, { ok: false, lines: ["this machine holds no copy of pi"] });
});
