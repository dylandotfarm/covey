// A stand-in ACP agent for `acp.test.ts` (#250): JSON-RPC on stdio, one
// message per line, with just enough of the protocol to drive covey's backend.
//
// What it does is set by FAKE_ACP, a JSON object:
//   systemPrompt  advertise `sessionCapabilities.systemPrompt`
//   loadSession   advertise `loadSession`
//   authRequired  answer session/new with the auth-required error
//   deaf          ignore session/cancel, so a "wait" prompt never ends
// Every request it receives is appended, as one JSON line, to FAKE_ACP_LOG.
//
// A prompt whose text contains:
//   "tool"     reports a tool call, asks permission for it, and finishes it
//                with the outcome in its output
//   "plan"     reports a plan of two steps, both done
//   "wait"     waits until it is cancelled, then answers `cancelled`
// and every prompt ends with the text "echo: <the text>" in two chunks.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const cfg = JSON.parse(process.env.FAKE_ACP ?? "{}");
const log = process.env.FAKE_ACP_LOG;
let nextId = 1000;
const waiting = new Map();
let cancel = null;

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ id, method, params }); });

async function prompt(p) {
  const text = p.prompt.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const sid = p.sessionId;
  if (text.includes("wait")) {
    await new Promise((r) => (cancel = r));
    return { stopReason: "cancelled" };
  }
  if (text.includes("tool")) {
    update(sid, { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Run ls", kind: "execute", status: "pending", rawInput: { command: "ls" } });
    const res = await ask("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "call-1", title: "Run ls", kind: "execute", rawInput: { command: "ls" } },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    const picked = res.outcome.outcome === "selected" ? res.outcome.optionId : "cancelled";
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: picked === "no" ? "failed" : "completed", content: [{ type: "content", content: { type: "text", text: `outcome ${picked}` } }] });
  }
  if (text.includes("plan")) {
    update(sid, { sessionUpdate: "plan", entries: [{ content: "one", priority: "high", status: "completed" }, { content: "two", priority: "low", status: "completed" }] });
  }
  update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo: " } });
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.split("\n").at(-1) } });
  return { stopReason: "end_turn" };
}

const models = { id: "model", name: "Model", category: "model", type: "select", currentValue: "fake/small", options: [{ value: "fake/small", name: "Small" }, { value: "openrouter/qwen/qwen3-coder", name: "Qwen" }] };

const handlers = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: !!cfg.loadSession, promptCapabilities: { image: false }, sessionCapabilities: cfg.systemPrompt ? { systemPrompt: {} } : {} },
    authMethods: [{ id: "login", name: "fake login" }],
    agentInfo: { name: "fake", version: "0.0.1" },
  }),
  "session/new": () => {
    if (cfg.authRequired) throw Object.assign(new Error("Authentication required"), { code: -32000 });
    const sessionId = `fake-${process.pid}`;
    setTimeout(() => update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "init", description: "write AGENTS.md" }] }), 5);
    return { sessionId, modes: { currentModeId: "build", availableModes: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }] }, configOptions: [models] };
  },
  "session/load": (p) => {
    // A load replays the conversation, which covey must not paint again.
    update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "history" } });
    return { modes: null, configOptions: [models] };
  },
  "session/prompt": prompt,
  "session/set_mode": () => ({}),
  "session/set_config_option": (p) => ({ configOptions: [{ ...models, currentValue: p.value }] }),
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method && log) appendFileSync(log, JSON.stringify({ method: msg.method, params: msg.params }) + "\n");
  if (msg.method === "session/cancel") { if (!cfg.deaf) cancel?.(); return; }
  if (msg.method && msg.id !== undefined) {
    const h = handlers[msg.method];
    if (!h) return send({ id: msg.id, error: { code: -32601, message: `no ${msg.method}` } });
    try { send({ id: msg.id, result: await h(msg.params) }); }
    catch (e) { send({ id: msg.id, error: { code: e.code ?? -32603, message: e.message } }); }
    return;
  }
  if (msg.id !== undefined && waiting.has(msg.id)) { waiting.get(msg.id)(msg.result); waiting.delete(msg.id); }
});
