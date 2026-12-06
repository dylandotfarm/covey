import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDecideArgs, runDecide } from "./decide.js";
import type { Rpc } from "./loop.js";

const REQ = '{"state":{"a":1},"questions":{"q":{"type":"noul","instructions":"yes?"}}}';

test("covey decide reads one request from stdin or a file", () => {
  const read = (p: string) => (p === "-" || p === "r.json" ? REQ : p === "arr.json" ? "[1]" : "not json");
  assert.deepEqual(parseDecideArgs(["decide"], read), { request: { state: { a: 1 }, questions: { q: { type: "noul", instructions: "yes?" } } } });
  assert.deepEqual(parseDecideArgs(["decide", "r.json"], read), parseDecideArgs(["decide", "-"], read));
  assert.match((parseDecideArgs(["decide", "arr.json"], read) as { error: string }).error, /one object/);
  assert.match((parseDecideArgs(["decide", "x.json"], read) as { error: string }).error, /could not read a request from x\.json/);
  assert.match((parseDecideArgs(["decide", "a", "b"], read) as { error: string }).error, /one file at most/);
  assert.ok("request" in parseDecideArgs(["decide", "--port", "3799"], read), "--port is the daemon's, not a file");
});

test("covey decide prints the daemon's answer as one JSON line, and a refusal as its sentence", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const rpc = (answer: unknown, fail?: string): Rpc => ({
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "decision.ask" && fail) throw new Error(fail);
      return method === "hello" ? {} : answer;
    },
    close: () => {},
  } as unknown as Rpc);
  const report = { model: "jev-latest", threshold: 0.7, answers: { q: { type: "noul", noul: 0.9, p: 0.9, sure: true } } };
  const ok = await runDecide({ state: {}, questions: {} }, { threadId: "t1", port: 1 }, async () => rpc(report));
  assert.deepEqual(ok, { ok: true, lines: [JSON.stringify(report)] });
  assert.deepEqual(calls.at(-1), { method: "decision.ask", params: { threadId: "t1", state: {}, questions: {} } });
  const no = await runDecide({ state: {}, questions: {} }, { threadId: undefined, port: 1 }, async () => rpc(null, "the key JEV_API_KEY is not set on this machine"));
  assert.deepEqual(no, { ok: false, lines: ["the key JEV_API_KEY is not set on this machine"] });
});
