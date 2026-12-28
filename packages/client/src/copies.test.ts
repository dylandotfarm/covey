import { test } from "node:test";
import assert from "node:assert/strict";
import type { CopyShell, CopySource, Project, Thread } from "@covey/protocol";
import { findCopy, foldCopy, machineIsAway, type CopyHolder } from "./copies.js";
import { Outbox } from "./outbox.js";

const source = (syncedAt: string | null): CopySource => ({ machineId: "box", name: "box", syncedAt, threads: 1, behind: 0, error: null });
const shell = (s: CopySource): CopyShell => ({ source: s, projects: [], threads: [] });
function holder(key: string, o: { local?: boolean; syncedAt?: string; old?: boolean; none?: boolean }): CopyHolder {
  const s = source(o.syncedAt ?? null);
  const rpc = async (method: string) => {
    if (o.old) throw new Error(`unknown method ${method}`);
    return method === "copy.status" ? { enabled: true, sources: o.none ? [] : [s] } : shell(s);
  };
  return { key, ...(o.local ? { local: true } : {}), rpc: rpc as CopyHolder["rpc"] };
}

test("a machine is away after it settled offline or missed three dials, and never while a link only blinked", () => {
  assert.equal(machineIsAway("connected", 0), false);
  assert.equal(machineIsAway("disconnected", 1), false);
  assert.equal(machineIsAway("error", 3), true);
  assert.equal(machineIsAway("offline", 0), true);
});

test("the copy on this client's own machine wins, then the newest, and an old daemon holds none", async () => {
  const pi = holder("pi", { syncedAt: "2026-12-28T10:00:00Z" }), mac = holder("mac", { syncedAt: "2026-12-28T09:00:00Z" });
  assert.equal((await findCopy([mac, pi, holder("old", { old: true })], "box"))?.held.key, "pi");
  assert.equal((await findCopy([pi, { ...mac, local: true }], "box"))?.held.key, "mac");
  assert.equal(await findCopy([holder("pi", { none: true })], "box"), null);
});

test("a copy fills a machine that never answered, and only marks what went elsewhere on one that did", () => {
  const t = (id: string, over: Partial<Thread> = {}) => ({ id, title: "copy", ...over }) as Thread;
  const s: CopyShell = { source: source(null), projects: [{ id: "p" } as Project], threads: [t("a"), t("b", { movedTo: { machineId: "mac", threadId: "z" } })] };
  const never = { projects: new Map<string, Project>(), threads: new Map<string, Thread>() };
  foldCopy(never, s);
  assert.deepEqual([[...never.projects.keys()], [...never.threads.keys()]], [["p"], ["a", "b"]]);
  const was = { projects: new Map([["p", { id: "p", title: "own" } as Project]]), threads: new Map([["a", t("a", { title: "own" })], ["b", t("b", { title: "own" })]]) };
  foldCopy(was, s);
  assert.equal(was.threads.get("a")!.title, "own");
  assert.equal(was.threads.get("b")!.movedTo?.machineId, "mac");
});

test("the messages that wait go with a conversation, in order, under new turn ids; one that failed stays", () => {
  const box = new Outbox();
  const from = { machine: "box", threadId: "a" }, to = { machine: "mac", threadId: "z" };
  for (const [turnId, state] of [["1", "waiting"], ["2", "failed"], ["3", "waiting"]] as const) {
    box.add({ ...from, turnId, draft: turnId, text: turnId, attachments: [] });
    box.update(from.machine, from.threadId, turnId, { state });
  }
  let n = 0;
  const moved = box.rehome(from, to, () => `n${n++}`);
  assert.deepEqual(moved.map((m) => [m.text, m.turnId, m.state]), [["1", "n0", "sending"], ["3", "n1", "sending"]]);
  assert.deepEqual(box.of("box", "a").map((m) => m.turnId), ["2"]);
  assert.equal(box.of("mac", "z").length, 2);
});
