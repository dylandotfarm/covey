/**
 * `covey admin chat move` (#270): the chat moves itself when its own turn ends.
 *
 * The move's mechanics are proven against two engines in
 * `packages/daemon/src/chatMove.test.ts`. What is proven here is the command:
 * how it reads, what it refuses by name, that the reader is asked before
 * anything is copied, that a busy chat is *deferred* and an idle one moved,
 * and that the background step waits for the end of the turn.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PeerMachine, Project, Thread } from "@covey/protocol";
import { parseAdminArgs, runAdmin, type AdminSnapshot } from "./admin.js";
import { CHAT_WAIT } from "./adminChat.js";
import type { Rpc } from "./loop.js";

const parse = (line: string) => parseAdminArgs(line.split(" "));

const CHAT: Project = { id: "pc", title: "covey", kind: "local", localId: ".covey", workspaceRoot: "/h/.covey/local/.covey", repositoryIdentity: null } as unknown as Project;
const thread = (status: string): Thread => ({
  id: "c1c1c1c1", projectId: "pc", title: "covey chat", createdAt: "2026-01-01T00:00:00Z", archivedAt: null, movedTo: null,
  status, latestTurn: status === "running" ? { state: "running" } : null, pendingApprovals: 0, queuedTurns: 0,
}) as unknown as Thread;

type Fake = { name: string; fleet?: string | null; snap: AdminSnapshot; asleep?: boolean };

/** This machine (the chat's) and its peers; each records what it was asked. */
function fleet(here: { statuses: string[]; badToken?: string }, peers: Fake[]) {
  const calls: [string, string, unknown][] = [];
  let polls = 0;
  const rpcFor = (who: string, answer: (m: string, p: unknown) => unknown): Rpc => ({
    call: async (m: string, p: unknown) => { calls.push([who, m, p]); return answer(m, p); }, close: () => {},
  }) as unknown as Rpc;
  const mine = rpcFor("here", (m) => {
    if (m === "hello") return { name: "dylan", machineId: "m-dylan", settings: { fleet: null } };
    if (m === "machine.access") return { peers: peers.map((p) => ({ name: p.name, url: `ws://${p.name}:3790`, token: "tok", machineId: `m-${p.name}` } as PeerMachine)) };
    if (m === "shell.snapshot") {
      const status = here.statuses[Math.min(polls++, here.statuses.length - 1)]!;
      return { projects: [CHAT], threads: [thread(status)] };
    }
    if (m === "admin.ask") return { ok: true, token: "tok1" };
    if (m === "chat.moveToken" && here.badToken) throw new Error(here.badToken);
    if (m === "thread.listDir") return { entries: [], truncated: false };
    if (m === "thread.export") return { version: 1, project: CHAT, thread: thread("idle"), items: [], transcripts: [] };
    return { ok: true };
  });
  const connect = async (url: string): Promise<Rpc> => {
    if (url.startsWith("ws://127.0.0.1")) return mine;
    const peer = peers.find((p) => url.startsWith(`ws://${p.name}:`))!;
    if (peer.asleep) throw new Error("connect ETIMEDOUT");
    return rpcFor(peer.name, (m) => {
      if (m === "hello") return { name: peer.name, machineId: `m-${peer.name}`, settings: { fleet: peer.fleet ?? null } };
      if (m === "shell.snapshot") return peer.snap;
      if (m === "thread.import") return { threadId: "ffffffff-new", projectId: "pp" };
      return { ok: true };
    });
  };
  return { calls, connect };
}

const ENV = { threadId: "c1c1c1c1", port: 3790, adminKey: "k" };
const EMPTY: AdminSnapshot = { projects: [], threads: [] };
const FAST = { pollMs: 1, maxMs: 200, settled: 2 };
const moveReq = (to: string, finish = false) => ({ kind: "chat.move" as const, to, ...(finish ? { finish: true, token: "tok1" } : {}) });
const run = (f: ReturnType<typeof fleet>, to: string, env: Parameters<typeof runAdmin>[1] = ENV, finish = false) =>
  runAdmin(moveReq(to, finish), env, f.connect, 200);

test("each spelling reads, and --on is refused because the chat moves from where it is", () => {
  assert.deepEqual(parse("admin chat move --to box"), { request: { kind: "chat.move", to: "box" } });
  assert.deepEqual(parse("admin chat move --to box --finish --token tok1"), { request: { kind: "chat.move", to: "box", finish: true, token: "tok1" } });
  assert.match((parse("admin chat move --to box --finish") as { error: string }).error, /needs the --token that the reader's yes made/);
  assert.match((parse("admin chat move --to box --token tok1") as { error: string }).error, /--token belongs to --finish/);
  assert.ok("error" in parse("admin chat move") && /needs --to/.test((parse("admin chat move") as { error: string }).error));
  assert.ok(/no --on/.test((parse("admin chat move --to box --on x") as { error: string }).error));
  assert.ok(/--finish and --token belong/.test((parse("admin thread move 4f21 --to box --finish") as { error: string }).error));
  assert.ok(/chat takes move/.test((parse("admin chat delete") as { error: string }).error));
});

test("a chat that is working asks the reader, then starts the background step and returns", async () => {
  const f = fleet({ statuses: ["running"] }, [{ name: "box", snap: EMPTY }]);
  const started: string[][] = [];
  const out = await run(f, "box", { ...ENV, defer: (a) => started.push(a) });
  assert.equal(out.ok, true, out.lines.join("\n"));
  assert.deepEqual(started, [["admin", "chat", "move", "--to", "box", "--finish", "--token", "tok1"]]);
  assert.deepEqual((f.calls.find((c) => c[1] === "admin.ask")![2] as { grantMove: unknown }).grantMove, { to: "m-box" });
  assert.match(out.lines.join(" "), /End your turn now/);
  // The reader was asked, in words that say what is deleted, and nothing was copied.
  const ask = f.calls.find((c) => c[1] === "admin.ask")!;
  // One plain line, and what is deleted folds under it (#331).
  assert.equal((ask[2] as { summary: string }).summary, "Move the covey chat from dylan to box");
  assert.match((ask[2] as { details: string }).details, /dylan's copy of the chat is deleted/);
  assert.ok(!f.calls.some((c) => ["thread.export", "thread.import"].includes(c[1])), "nothing is exported before the turn ends");
});

test("a no from the reader stops it: nothing is started or copied", async () => {
  const f = fleet({ statuses: ["running"] }, [{ name: "box", snap: EMPTY }]);
  const started: string[][] = [];
  const asked = f.connect;
  const out = await runAdmin(moveReq("box"), { ...ENV, defer: (a) => started.push(a) }, async (url) => {
    const r = await asked(url);
    return url.startsWith("ws://127.0.0.1") ? { call: async (m: string, p: unknown) => { if (m === "admin.ask") throw new Error("the reader said no"); return r.call(m, p); }, close: () => {} } as Rpc : r;
  }, 200);
  assert.equal(out.ok, false);
  assert.match(out.lines.join(" "), /the reader said no/);
  assert.deepEqual(started, []);
});

test("refusals are by name, and nothing is asked or changed", async () => {
  const cases: [string, Fake, RegExp][] = [
    ["box", { name: "box", snap: { projects: [CHAT], threads: [] } }, /box already holds a covey chat/],
    ["lab", { name: "lab", fleet: "work", snap: EMPTY }, /lab is in the fleet work.*belongs to the fleet covey/],
    ["box", { name: "box", asleep: true, snap: EMPTY }, /box did not answer/],
    ["nowhere", { name: "box", snap: EMPTY }, /knows no machine called nowhere/],
    ["dylan", { name: "box", snap: EMPTY }, /already on dylan/],
  ];
  for (const [to, peer, why] of cases) {
    const f = fleet({ statuses: ["idle"] }, [peer]);
    const out = await run(f, to);
    assert.equal(out.ok, false, to);
    assert.match(out.lines.join(" "), why);
    assert.ok(!f.calls.some((c) => c[1] === "admin.ask" || c[1] === "thread.import"), `${to}: nothing asked or imported`);
  }
});

test("the background step waits until the turn has ended, then copies and deletes", async () => {
  const f = fleet({ statuses: ["running", "running", "idle", "idle"] }, [{ name: "box", snap: EMPTY }]);
  // `--finish` asks nothing: the reader answered when the command ran.
  const out = await runAdmin(moveReq("box", true), ENV, f.connect, 200, FAST);
  assert.equal(out.ok, true, out.lines.join("\n"));
  assert.match(out.lines.join(" "), /moved the covey chat from dylan to box, where it is ffffffff, with 0 files/);
  const order = f.calls.map((c) => `${c[0]}:${c[1]}`).filter((x) => /export|import|moveToken/.test(x));
  assert.deepEqual(order, ["here:chat.moveToken", "here:thread.export", "box:thread.import", "here:chat.moveToken"]);
  // The token is checked first, and the delete goes through the daemon's check of it.
  const [check, use] = f.calls.filter((c) => c[1] === "chat.moveToken").map((c) => c[2]);
  assert.deepEqual(check, { token: "tok1", to: "m-box" });
  assert.deepEqual(use, { token: "tok1", to: "m-box", delete: true });
  assert.ok(!f.calls.some((c) => c[1] === "command"), "no plain delete is sent");
  assert.ok(!f.calls.some((c) => c[1] === "admin.ask"), "a --finish asks nothing");
});

test("a failure in the background step is sent to the chat as a message", async () => {
  const f = fleet({ statuses: ["idle", "idle", "idle"] }, [{ name: "box", snap: { projects: [CHAT], threads: [] } }]);
  const out = await runAdmin(moveReq("box", true), ENV, f.connect, 200, FAST);
  assert.equal(out.ok, false);
  const sent = f.calls.find((c) => c[1] === "admin.command")![2] as { command: { type: string; threadId: string; text: string } };
  assert.equal(sent.command.type, "turn.send");
  assert.equal(sent.command.threadId, "c1c1c1c1");
  assert.match(sent.command.text, /did not happen: box already holds a covey chat/);
  assert.ok(CHAT_WAIT.maxMs > 60_000, "the real wait is minutes");
});

test("a --finish whose token the daemon refuses copies nothing and tells the chat", async () => {
  const f = fleet({ statuses: ["idle"], badToken: "this move token was used already" }, [{ name: "box", snap: EMPTY }]);
  const out = await runAdmin(moveReq("box", true), ENV, f.connect, 200, FAST);
  assert.equal(out.ok, false);
  assert.match(out.lines.join(" "), /used already/);
  assert.ok(!f.calls.some((c) => ["thread.export", "thread.import"].includes(c[1])), "nothing was copied");
  assert.ok(f.calls.some((c) => c[1] === "admin.command"), "the chat was told");
});

test("the move of an idle chat asks, and deletes only through the token", async () => {
  const f = fleet({ statuses: ["idle"] }, [{ name: "box", snap: EMPTY }]);
  const out = await run(f, "box");
  assert.equal(out.ok, true, out.lines.join("\n"));
  assert.ok(f.calls.some((c) => c[1] === "admin.ask"));
  assert.deepEqual(f.calls.filter((c) => c[1] === "chat.moveToken").at(-1)![2], { token: "tok1", to: "m-box", delete: true });
});
