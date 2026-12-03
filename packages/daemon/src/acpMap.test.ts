/**
 * The pure halves of the ACP backend (#250): the JSON-RPC framing, and the
 * rules that turn ACP's words into covey's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { RpcError, RpcPeer } from "./acpRpc.js";
import {
  agentModeFor, approvalItem, autoAnswer, commandInfos, modelChoice, permissionOutcome, planText, toolItem, toolName,
  type AcpPermissionOption,
} from "./acpMap.js";
import { acpAgentInfos, findAgentBinary } from "./acpAgents.js";
import { preambleWithoutPlugin } from "./plugin.js";

function pair() {
  const sent: { id?: number; method?: string; result?: unknown; error?: { message: string } }[] = [];
  const got: { method: string; params: unknown }[] = [];
  const peer = new RpcPeer((line) => sent.push(JSON.parse(line)), {
    onRequest: async (method, params) => { if (method === "boom") throw new Error("it broke"); return { echo: params }; },
    onNotification: (method, params) => got.push({ method, params }),
  });
  return { peer, sent, got };
}

test("a line can arrive in pieces, and a response settles its own request", async () => {
  const { peer, sent } = pair();
  const a = peer.request("one", { x: 1 });
  const b = peer.request("two", {});
  assert.deepEqual(sent.map((m) => [m.id, m.method]), [[1, "one"], [2, "two"]]);
  peer.feed('{"jsonrpc":"2.0","id":2,"res');
  peer.feed('ult":"second"}\n{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"login"}}\n');
  assert.equal(await b, "second");
  await assert.rejects(a, (e: unknown) => e instanceof RpcError && e.code === -32000 && e.message === "login");
});

test("the other side's requests are answered, and a throw is an error answer", async () => {
  const { peer, sent, got } = pair();
  peer.feed('{"jsonrpc":"2.0","id":7,"method":"ask","params":{"q":1}}\n{"jsonrpc":"2.0","id":8,"method":"boom"}\n{"jsonrpc":"2.0","method":"note","params":3}\nnot json\n');
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent.find((m) => m.id === 7)?.result, { echo: { q: 1 } });
  assert.equal(sent.find((m) => m.id === 8)?.error?.message, "it broke");
  assert.deepEqual(got, [{ method: "note", params: 3 }]);
});

test("a closed peer fails what waits and refuses what comes", async () => {
  const { peer } = pair();
  const a = peer.request("one", {});
  peer.close(new Error("gone"));
  await assert.rejects(a, /gone/);
  await assert.rejects(peer.request("two", {}), /gone/);
});

const OPTIONS: AcpPermissionOption[] = [
  { optionId: "y", name: "Allow", kind: "allow_once" },
  { optionId: "a", name: "Always", kind: "allow_always" },
  { optionId: "n", name: "Reject", kind: "reject_once" },
];

test("an answer picks the agent's own option, and no option of the kind is a cancel", () => {
  assert.deepEqual(permissionOutcome(OPTIONS, { behavior: "allow" }), { outcome: "selected", optionId: "y" });
  assert.deepEqual(permissionOutcome(OPTIONS, { behavior: "allow", updatedPermissions: [{}] }), { outcome: "selected", optionId: "a" });
  assert.deepEqual(permissionOutcome(OPTIONS, { behavior: "deny" }), { outcome: "selected", optionId: "n" });
  assert.deepEqual(permissionOutcome([OPTIONS[0]!], { behavior: "deny" }), { outcome: "cancelled" });
  // An agent that offers only "always" is still allowed once by an allow.
  assert.deepEqual(permissionOutcome([OPTIONS[1]!], { behavior: "allow" }), { outcome: "selected", optionId: "a" });
});

test("an approval offers 'always' only when the agent does", () => {
  const base = { id: "req:1", threadId: "t", turnId: null, seq: 0, createdAt: "x", updatedAt: "x" };
  const call = { toolCallId: "c", title: "Edit a.ts", kind: "edit" as const, rawInput: { path: "a.ts" } };
  const with_ = approvalItem({ sessionId: "s", toolCall: call, options: OPTIONS }, "1", base);
  assert.equal(with_.summary, "Edit a.ts");
  assert.equal(with_.toolName, "Edit");
  assert.equal(with_.suggestions.length, 1);
  assert.equal(approvalItem({ sessionId: "s", toolCall: call, options: [OPTIONS[0]!] }, "1", base).suggestions.length, 0);
});

test("covey's modes answer for an agent that has none of its own", () => {
  assert.equal(autoAnswer("bypassPermissions", "execute"), "allow");
  assert.equal(autoAnswer("acceptEdits", "edit"), "allow");
  assert.equal(autoAnswer("acceptEdits", "execute"), null);
  assert.equal(autoAnswer("plan", "edit"), "deny");
  assert.equal(autoAnswer("plan", "read"), null);
  assert.equal(autoAnswer("default", "edit"), null);
  const modes = { currentModeId: "build", availableModes: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }, { id: "yolo", name: "YOLO" }] };
  assert.equal(agentModeFor("plan", modes), "plan");
  assert.equal(agentModeFor("bypassPermissions", modes), "yolo");
  assert.equal(agentModeFor("default", modes), "build");
  assert.equal(agentModeFor("acceptEdits", modes), null);
  assert.equal(agentModeFor("plan", null), null);
});

test("a model is chosen from the values the agent lists, and nothing else is sent", () => {
  const options = [{ id: "m", name: "Model", category: "model", type: "select" as const, currentValue: "a/x",
    options: [{ group: "openrouter", name: "OpenRouter", options: [{ value: "openrouter/qwen/qwen3-coder", name: "Qwen" }] }, { value: "a/x", name: "X" }] }];
  assert.deepEqual(modelChoice(options, "openrouter/qwen/qwen3-coder"), { configId: "m", value: "openrouter/qwen/qwen3-coder" });
  assert.deepEqual(modelChoice(options, "qwen/qwen3-coder"), { configId: "m", value: "openrouter/qwen/qwen3-coder" });
  assert.deepEqual(modelChoice(options, "opus"), { refused: "it offers no model named opus" });
  assert.deepEqual(modelChoice(null, "x"), { refused: "it has no model option" });
});

test("a tool call update keeps what it does not repeat", () => {
  const base = { id: "i", threadId: "t", turnId: "u", seq: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const first = toolItem({ toolCallId: "c", title: "Read a.ts", kind: "read", status: "pending", rawInput: { path: "a.ts" } }, null, base);
  assert.equal(first.status, "running");
  assert.equal(first.toolName, "Read");
  const later = { ...base, id: "other", updatedAt: "2026-01-01T00:00:02.000Z" };
  const done = toolItem({ toolCallId: "c", status: "completed", content: [{ type: "content", content: { type: "text", text: "hi" } }] }, first, later);
  assert.deepEqual([done.id, done.summary, done.toolName, done.output, done.durationMs], ["i", "Read a.ts", "Read", "hi", 2000]);
  assert.deepEqual((done.input as { path: string }).path, "a.ts");
  const failed = toolItem({ toolCallId: "c", status: "failed", content: [{ type: "diff", path: "b.ts", newText: "new" }] }, first, later);
  assert.equal(failed.isError, true);
  assert.equal(failed.output, "new file b.ts\nnew");
  assert.equal(toolName({ toolCallId: "x", kind: "switch_mode" }), "Switch mode");
  assert.equal(toolItem({ toolCallId: "c", kind: "other", status: "completed" }, first, later).toolName, "Read");
});

test("a plan reads as a checklist, and commands lose their slash and their twins", () => {
  assert.equal(planText([{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }, { content: "c", status: "pending" }]), "[x] a\n[>] b\n[ ] c");
  assert.deepEqual(commandInfos([{ name: "/init", description: "d", input: { hint: "<x>" } }, { name: "init" }]), [
    { name: "init", description: "d", argumentHint: "<x>", source: "sdk" },
  ]);
});

test("an agent is found on the PATH, and the machine reports which are there", () => {
  const node = process.execPath;
  const dir = node.slice(0, node.lastIndexOf("/"));
  const name = node.slice(node.lastIndexOf("/") + 1);
  assert.equal(findAgentBinary(name, { PATH: dir }, "/nonexistent"), node);
  assert.equal(findAgentBinary("covey-no-such-agent", { PATH: dir }, "/nonexistent"), null);
  const infos = acpAgentInfos((c) => (c === "goose" ? "/bin/goose" : null));
  assert.deepEqual(infos.find((a) => a.id === "goose"), { id: "goose", name: "Goose", installed: true });
  assert.equal(infos.find((a) => a.id === "opencode")?.installed, false);
});

test("the note for an agent with no plugin names the skill's file", () => {
  const note = preambleWithoutPlugin("Load the `covey` skill.", ["/srv/covey/plugin"]);
  assert.match(note, /^Load the `covey` skill\.\n\n/);
  assert.match(note, /\/srv\/covey\/plugin\/skills\/covey\/SKILL\.md/);
});
