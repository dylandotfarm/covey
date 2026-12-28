import { test } from "node:test";
import assert from "node:assert/strict";
import type { Thread } from "@covey/protocol";
import { parseCheckInArgs, runCheckIn } from "./checkIn.js";
import type { Rpc } from "./loop.js";

test("each spelling asks for what it says, and a wrong one is a sentence", () => {
  const ok = (...a: string[]) => { const r = parseCheckInArgs(["check-in", ...a]); assert.ok("request" in r, JSON.stringify(r)); return r.request; };
  const bad = (...a: string[]) => { const r = parseCheckInArgs(["check-in", ...a]); assert.ok("error" in r, `${a.join(" ")} parsed`); return r.error; };
  assert.deepEqual(ok(), { kind: "list" });
  assert.deepEqual(ok("--on", "box"), { kind: "list", on: "box" });
  assert.deepEqual(ok("30m"), { kind: "set", every: 1_800_000 });
  assert.deepEqual(ok("off", "ab12", "--on", "box"), { kind: "set", every: null, thread: "ab12", on: "box" });
  assert.deepEqual(ok("12h", "ab12"), { kind: "set", every: 12 * 3_600_000, thread: "ab12" });
  assert.deepEqual(ok("done"), { kind: "set", every: "done" });
  assert.match(bad("25h"), /from 1m to 24h/);
  assert.match(bad("10s"), /from 1m to 24h/);
  assert.match(bad("soon"), /not a check-in/);
  assert.match(bad("--on"), /needs a value/);
  assert.match(bad("--every", "1h"), /unknown flag/);
});

test("it changes only the live threads this thread spawned", async () => {
  const t = (id: string, parent: string, over = {}) => ({ id, title: id, status: "idle", pendingApprovals: 0, archivedAt: null, movedTo: null, origin: { by: "user", parentThreadId: parent }, ...over }) as unknown as Thread;
  const threads = [t("aaaa", "sup"), t("abbb", "sup"), t("cccc", "other"), t("dddd", "sup", { archivedAt: "x" }), t("eeee", "sup", { reviewOf: {} })];
  const sent: { threadId: string; every: number | null }[] = [];
  const connect = async () => ({ call: async (m: string, p: never) => { if (m === "command") sent.push(p); return m === "hello" ? { name: "desk", machineId: "m" } : m === "shell.snapshot" ? { threads } : {}; }, close() {} }) as unknown as Rpc;
  const env = { threadId: "sup", port: 1 } as never;
  assert.equal((await runCheckIn({ kind: "set", every: null }, env, connect)).ok, true);
  assert.deepEqual(sent.map((s) => [s.threadId, s.every]), [["aaaa", null], ["abbb", null]]);
  assert.match((await runCheckIn({ kind: "set", every: 60_000, thread: "a" }, env, connect)).lines[0]!, /names 2 threads/);
  assert.match((await runCheckIn({ kind: "set", every: 60_000, thread: "cccc" }, env, connect)).lines[0]!, /no live thread named cccc/);
  assert.equal((await runCheckIn({ kind: "list" }, env, connect)).lines.length, 2);
});
