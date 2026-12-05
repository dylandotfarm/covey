import { test } from "node:test";
import assert from "node:assert/strict";
import type { JournalEntry } from "@covey/protocol";
import { describeEvents, parseEventsArgs, runEvents, spanMs } from "./events.js";
import type { Rpc } from "./loop.js";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const req = (argv: string[]) => (parseEventsArgs(["events", ...argv], () => NOW) as { request: { query: object; mine: boolean; json: boolean } }).request;
const err = (argv: string[]) => (parseEventsArgs(["events", ...argv], () => NOW) as { error: string }).error;

test("covey events asks for the newest events, or narrows them", () => {
  assert.deepEqual(req([]), { query: {}, mine: false, json: false });
  assert.deepEqual(req(["--kind", "pr.merged", "--thread", "ab12", "--batch", "b", "--limit", "5", "--mine", "--json", "--port", "3799"]),
    { query: { kind: "pr.merged", thread: "ab12", batch: "b", limit: 5 }, mine: true, json: true });
  assert.deepEqual(req(["--since", "2h"]).query, { since: "2026-12-05T10:00:00.000Z" });
});

test("a spelling covey cannot read is a sentence", () => {
  assert.match(err(["--nope"]), /does not know --nope/);
  assert.match(err(["--kind"]), /needs a value/);
  assert.match(err(["--limit", "0"]), /whole number of 1 or more/);
  assert.match(err(["--since", "soon"]), /like 90s, 15m, 2h or 3d/);
  assert.equal(spanMs("3d"), 3 * 86_400_000);
  assert.equal(spanMs("3"), null);
});

const row: JournalEntry = {
  event: { id: "e1234567-0000", kind: "pr.merged", at: "2026-12-05T10:00:03.000Z", source: "covey", machine: "m", fleet: null, project: "p", thread: "t1234567-aa", batch: "b9876543-bb", cause: "c7654321-cc", links: [{ kind: "pull", label: "#9", url: "u" }], data: { role: "author", by: "covey", method: "merge" } },
  actions: [{ rule: "merged.archive", action: "note", state: "done", detail: null, at: "x" }, { rule: "merged.archive", action: "archive", state: "failed", detail: "busy", at: "x" }],
};

test("the journal reads as one line for each event and one for each action", () => {
  const lines = describeEvents([row]);
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /^2026-12-05 10:00:03  pr\.merged\s+thread t1234567  event e1234567  batch b9876543  #9  caused by c7654321$/);
  assert.equal(lines[1], "    merged.archive → note: done");
  assert.equal(lines[2], "    merged.archive → archive: failed (busy)");
  assert.match(describeEvents([])[0]!, /no events match/);
});

function fake(answer: unknown, calls: { method: string; params: unknown }[] = []): (url: string) => Promise<Rpc> {
  return async () => ({ call: async (method, params) => { calls.push({ method, params }); return method === "events.list" ? answer : {}; }, close() {} });
}

test("--mine speaks for this thread, and asks the daemon for its events", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const out = await runEvents(req(["--mine"]) as never, { threadId: "tt", port: 1 }, fake({ events: [row] }, calls));
  assert.equal(out.ok, true);
  assert.deepEqual(calls.at(-1), { method: "events.list", params: { thread: "tt" } });
  assert.equal((await runEvents(req(["--mine"]) as never, { threadId: undefined, port: 1 }, fake({ events: [] }))).ok, false);
  const json = await runEvents(req(["--json"]) as never, { threadId: undefined, port: 1 }, fake({ events: [row] }));
  assert.equal((JSON.parse(json.lines[0]!) as JournalEntry[])[0]!.event.id, "e1234567-0000");
});

test("a daemon that does not answer is a sentence", async () => {
  const out = await runEvents(req([]) as never, { threadId: undefined, port: 9 }, async () => { throw new Error("connection refused"); });
  assert.deepEqual([out.ok, out.lines[0]], [false, "no covey daemon answers on port 9: connection refused"]);
});
