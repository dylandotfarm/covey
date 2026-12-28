/** The page and the phone read and continue the conversations of a machine that is away. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MachineInfo, Project, Thread, TimelineItem } from "@covey/protocol";
import { CopyDesk, type CopyClient } from "./copies.js";
import { addMachine, chatStep, composerKey, emptyState, openView, sendDraft, type SendGo } from "./state.js";

const thread = (id: string, projectId: string) => ({ id, projectId, title: id, createdAt: "2026-01-01T00:00:00Z", lastMessageAt: null, archivedAt: null, movedTo: null, status: "idle" }) as unknown as Thread;
const CHAT = { id: "chat", title: "covey", kind: "local", localId: ".covey" } as Project;
const said = { id: "i1", kind: "assistant", text: "from the copy", seq: 4 } as unknown as TimelineItem;
const settle = () => new Promise((r) => setTimeout(r, 5));

function away(yes: boolean) {
  const s = emptyState();
  const mac = addMachine(s, "ws://mac", "mac", true);
  mac.conn = "connected"; mac.info = { machineId: "m-mac", name: "mac", settings: {} } as unknown as MachineInfo;
  const box = addMachine(s, "ws://box", "box");
  box.machineId = "m-box"; box.conn = "offline";
  const calls: string[] = [], asked: string[] = [], sent: string[] = [], opened: string[] = [], failed: string[] = [], reloaded: string[] = [];
  const source = { machineId: "m-box", name: "box", syncedAt: null, threads: 1, behind: 0, error: null };
  const answers: Record<string, unknown> = {
    "copy.status": { enabled: true, sources: [source] },
    "copy.shell": { source, projects: [CHAT], threads: [thread("talk", "chat")] },
    "copy.thread": { seq: 0, thread: thread("talk", "chat"), items: [said], hasMore: false, commands: null },
    "copy.continue": { threadId: "talk-2", projectId: "chat-2" },
  };
  const macClient = { state: "connected", attempts: 0, rpc: async (m: string) => { calls.push(m); return answers[m]; } } as unknown as CopyClient;
  const boxClient = { state: "offline", attempts: 12, rpc: async () => { throw new Error("not connected"); } } as unknown as CopyClient & { state: string };
  const clients = new Map([["ws://mac", macClient], ["ws://box", boxClient]]);
  const send: SendGo = (m) => (m.machine === "ws://box" ? Promise.reject(new Error("not connected")) : (sent.push(`${m.threadId}: ${m.text}`), Promise.resolve()));
  const desk = new CopyDesk(s, clients, {
    schedule() {}, fail: (e) => failed.push(e.message), send, reload: (v) => reloaded.push(v.threadId),
    ask: async (q) => { asked.push(q); return yes; }, open: (m, t) => { opened.push(`${m} ${t}`); openView(s, m, t); },
  });
  return { s, clients, box, boxClient, desk, calls, asked, sent, opened, failed, reloaded, send };
}

test("a chat of a machine that is away opens from the copy", async () => {
  const x = away(true);
  x.desk.follow(x.box);
  await settle();
  assert.deepEqual(chatStep(x.s, "covey"), { kind: "thread", machine: "ws://box", threadId: "talk" });
  const v = openView(x.s, "ws://box", "talk");
  assert.equal(x.desk.load(v), true);
  await settle();
  assert.deepEqual([...v.items.values()].map((i) => i.id), ["i1"]);
  assert.equal(v.error, null);
  // The machine is back: its own transcript takes the place of the copy.
  x.box.conn = "connected"; x.boxClient.state = "connected";
  x.desk.follow(x.box);
  assert.deepEqual(x.reloaded, ["talk"]);
  assert.equal(x.box.copy, undefined);
});

test("a yes continues the conversation where the copy is, and the message that waits goes there", async () => {
  const x = away(true);
  x.desk.follow(x.box); await settle();
  openView(x.s, "ws://box", "talk");
  assert.equal(await sendDraft(x.s, "ws://box", "talk", "are you there?", x.send, () => {}), "not connected");
  x.s.drafts.set(composerKey("ws://box", "talk"), "and more");
  await x.desk.offer();
  assert.match(x.asked[0]!, /Continue this conversation on mac\?$/);
  assert.deepEqual(x.opened, ["ws://mac talk-2"]);
  assert.deepEqual(x.sent, ["talk-2: are you there?"]);
  assert.equal(x.s.drafts.get(composerKey("ws://mac", "talk-2")), "and more");
  assert.equal(x.box.threads.get("talk")!.movedTo?.threadId, "talk-2");
  assert.deepEqual(x.failed, []);
});

test("a no costs nothing: the message waits for its own machine", async () => {
  const x = away(false);
  x.desk.follow(x.box); await settle();
  openView(x.s, "ws://box", "talk");
  await sendDraft(x.s, "ws://box", "talk", "hello", x.send, () => {});
  await x.desk.offer();
  assert.equal(x.calls.includes("copy.continue"), false);
  assert.deepEqual(x.s.outbox.of("ws://box", "talk").map((m) => m.state), ["waiting"]);
});

test("when the machine with the copy goes away too, a third one is asked", async () => {
  const x = away(true);
  x.desk.follow(x.box); await settle();
  assert.equal(x.box.copy?.key, "ws://mac");
  const source = { machineId: "m-box", name: "box", syncedAt: null, threads: 1, behind: 0, error: null };
  const pi = addMachine(x.s, "ws://pi", "pi");
  pi.conn = "connected";
  x.clients.set("ws://pi", { state: "connected", attempts: 0, rpc: async (m: string) => (m === "copy.status" ? { enabled: true, sources: [source] } : { source, projects: [], threads: [] }) } as unknown as CopyClient);
  const mac = x.s.machines.get("ws://mac")!;
  mac.conn = "offline";
  x.clients.set("ws://mac", { state: "offline", attempts: 12, rpc: async () => { throw new Error("not connected"); } } as unknown as CopyClient);
  x.desk.follow(mac); await settle();
  assert.equal(x.box.copy?.key, "ws://pi");
});
