/**
 * The machine token never goes to an agent (#319), and a rotation reaches the
 * peer list of every machine that answers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { MachineInfo, PeerMachine } from "@covey/protocol";
import type { Rpc } from "./loop.js";
import { rotateToken, runTokenRotate, tokenHidden, withNewToken } from "./token.js";

test("covey info shows the token to a person at a terminal of their own, and to nothing else", () => {
  assert.equal(tokenHidden({}, true), null);
  assert.match(tokenHidden({ COVEY_THREAD_ID: "t1" }, true)!, /agent's session/);
  assert.match(tokenHidden({ CLAUDECODE: "1" }, true)!, /agent's session/, "a Claude Code tool call outside covey too");
  assert.match(tokenHidden({ COVEY_SHELL: "1" }, true)!, /covey shell/, "a ! command's output goes to the agent");
  assert.match(tokenHidden({}, false)!, /a program/, "a pipe is where another agent reads it");
});

test("the new token goes where the old one stood, and an entry with no token stays without one", () => {
  const peers: PeerMachine[] = [
    { name: "box", url: "ws://box:3790", token: "old", machineId: "m-box" },
    { name: "box-lan", url: "ws://10.0.0.2:3790", token: "old" },
    { name: "box-tail", url: "ws://box.ts.net:3790", machineId: "m-box" },
    { name: "pi", url: "ws://pi:3790", token: "pi-token", machineId: "m-pi" },
  ];
  const { machines, changed } = withNewToken(peers, "m-box", "old", "new");
  assert.equal(changed, true);
  assert.deepEqual(machines.map((m) => m.token), ["new", "new", undefined, "pi-token"]);
  assert.equal(withNewToken(machines, "m-box", "old", "new").changed, false, "a second run changes nothing");
});

interface FakeMachine { name: string; machineId: string; peers: PeerMachine[]; asleep?: boolean; sent: unknown[]; calls: string[] }

function fakeRpc(m: FakeMachine, rotated: { token: string }): Rpc {
  return {
    async call(method: string, params: unknown) {
      m.calls.push(method);
      if (method === "hello") return { name: m.name, machineId: m.machineId } as MachineInfo;
      if (method === "machine.access") return { token: m.machineId === "m-box" ? rotated.token : "x", addresses: [], peers: m.peers };
      if (method === "machine.rotateToken") { rotated.token = "new-token"; return { token: "new-token" }; }
      if (method === "command") { m.sent.push(params); m.peers = (params as { machines: PeerMachine[] }).machines; return { seq: 1 }; }
      throw new Error(`unknown ${method}`);
    },
    close() {},
  };
}

test("covey token rotate puts the new token in every peer list that held the old one, and prints none", async () => {
  const rotated = { token: "old-token" };
  const box: FakeMachine = { name: "box", machineId: "m-box", sent: [], calls: [], peers: [
    { name: "mac", url: "ws://mac:3790", token: "mac-token", machineId: "m-mac" },
    { name: "pi", url: "ws://pi:3790", machineId: "m-pi" },
    { name: "nas", url: "ws://nas:3790", machineId: "m-nas" },
  ] };
  const mac: FakeMachine = { name: "mac", machineId: "m-mac", sent: [], calls: [], peers: [{ name: "box", url: "ws://10.0.0.2:3790", token: "old-token", machineId: "m-box" }] };
  const pi: FakeMachine = { name: "pi", machineId: "m-pi", sent: [], calls: [], peers: [{ name: "box", url: "ws://box.ts.net:3790", machineId: "m-box" }] };
  const urls: string[] = [];
  const connect = async (url: string) => {
    urls.push(url);
    if (url.startsWith("ws://127.0.0.1")) return fakeRpc(box, rotated);
    if (url.startsWith("ws://mac")) return fakeRpc(mac, rotated);
    if (url.startsWith("ws://pi")) return fakeRpc(pi, rotated);
    throw new Error("connection refused");
  };
  let saved: [string, string] | null = null;
  const out = await runTokenRotate(["token", "rotate"], 3790, undefined, { connect, budgetMs: 1000, saveLocal: (o, n) => { saved = [o, n]; return 1; } });
  assert.equal(out.ok, true, out.lines.join("\n"));
  const text = out.lines.join("\n");
  assert.equal(text.includes("new-token") || text.includes("old-token"), false, "no token is printed");
  assert.match(text, /rotated the token of box/);
  assert.match(text, /mac: its peer list now holds the new token/);
  assert.match(text, /pi holds no token for box/);
  assert.match(text, /nas did not answer: connection refused/);
  assert.deepEqual(mac.peers.map((p) => p.token), ["new-token"]);
  assert.equal(pi.sent.length, 0, "a list with no token for box is not written");
  assert.deepEqual(saved, ["old-token", "new-token"]);
  assert.ok(urls.includes("ws://mac:3790?token=mac-token"), "each machine is reached with its own token");
});

test("covey token takes rotate and nothing else", async () => {
  const out = await runTokenRotate(["token"], 3790, undefined, { connect: async () => { throw new Error("no"); }, budgetMs: 1 });
  assert.equal(out.ok, false);
  assert.match(out.lines[0]!, /covey token rotate/);
});

test("the daemon's refusal of a thread comes back as the command's answer", async () => {
  const rpc: Rpc = {
    async call(method: string) {
      if (method === "hello") return { name: "box", machineId: "m-box" };
      if (method === "machine.access") return { token: "old", addresses: [], peers: [] };
      throw new Error("a thread cannot rotate the token of this machine");
    },
    close() {},
  };
  const out = await rotateToken(rpc, { name: "box", machineId: "m-box" } as MachineInfo, { connect: async () => rpc, budgetMs: 1 }).catch((e: Error) => ({ ok: false, lines: [e.message] }));
  assert.equal(out.ok, false);
  assert.match(out.lines[0]!, /a thread cannot rotate/);
});
