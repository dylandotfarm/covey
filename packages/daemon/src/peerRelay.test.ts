import { test } from "node:test";
import assert from "node:assert/strict";
import type { AskRelay, PeerMachine } from "@covey/protocol";
import { peerFor, relayAsk, type RelayRpc } from "./peerRelay.js";

/**
 * The one dial from a daemon to a daemon (#306). It sends only to the machine
 * the peer list names, checks that machine's id and fleet at `hello`, and
 * bounds the whole exchange.
 */

const HERE = { machineId: "m-box", fleet: null };
const PEERS: PeerMachine[] = [{ name: "dylan", url: "ws://dylan:3790", token: "tok", machineId: "m-dylan" }];
const RELAY = { kind: "ask", to: "sup", from: { machineId: "m-box", machineName: "box", threadId: "mem", title: "t" }, item: {} } as unknown as AskRelay;

function fake(info: { machineId: string; fleet?: string | null; name?: string }, o: { hang?: boolean } = {}) {
  const calls: [string, string, unknown][] = [];
  let closed = 0;
  const connect = async (url: string): Promise<RelayRpc> => {
    if (o.hang) return new Promise(() => {});
    return {
      call: async (m, p) => {
        calls.push([url, m, p]);
        if (m === "hello") return { name: info.name ?? "dylan", machineId: info.machineId, settings: { fleet: info.fleet ?? null } };
        return { delivered: true };
      },
      close: () => { closed++; },
    };
  };
  return { calls, connect, closed: () => closed };
}

test("the relay dials the peer with its token and sends ask.relay", async () => {
  const f = fake({ machineId: "m-dylan" });
  assert.deepEqual(await relayAsk(HERE, PEERS, "m-dylan", RELAY, f.connect), { delivered: true });
  assert.deepEqual(f.calls.map(([url, m]) => `${url} ${m}`), ["ws://dylan:3790?token=tok hello", "ws://dylan:3790?token=tok ask.relay"]);
  assert.equal(f.closed(), 1, "the socket is closed");
});

test("a machine the peer list does not name is refused before any dial", async () => {
  const f = fake({ machineId: "m-dylan" });
  await assert.rejects(relayAsk(HERE, PEERS, "m-other", RELAY, f.connect), /not in this machine's list of the fleet/);
  assert.equal(f.calls.length, 0);
  assert.equal(peerFor([{ name: "x", url: "ws://x" }], "m-x"), null, "a peer with no id names no machine");
});

test("an address that answers as another machine, or from another fleet, gets nothing", async () => {
  const other = fake({ machineId: "m-new", name: "newbox" });
  await assert.rejects(relayAsk(HERE, PEERS, "m-dylan", RELAY, other.connect), /now answers as another machine \(newbox\)/);
  assert.ok(!other.calls.some(([, m]) => m === "ask.relay"));
  const work = fake({ machineId: "m-dylan", fleet: "work" });
  await assert.rejects(relayAsk(HERE, PEERS, "m-dylan", RELAY, work.connect), /in another fleet/);
  assert.ok(!work.calls.some(([, m]) => m === "ask.relay"));
  // The covey chat supervises across fleets, so its relay goes.
  assert.deepEqual(await relayAsk({ ...HERE, everyFleet: true }, PEERS, "m-dylan", RELAY, work.connect), { delivered: true });
});

test("a machine that is asleep costs one budget and no more", async () => {
  const f = fake({ machineId: "m-dylan" }, { hang: true });
  const t0 = Date.now();
  await assert.rejects(relayAsk(HERE, PEERS, "m-dylan", RELAY, f.connect, 50), /no answer in 0.05s/);
  assert.ok(Date.now() - t0 < 1000);
});
