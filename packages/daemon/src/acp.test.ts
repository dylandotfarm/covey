/**
 * The ACP backend end to end (#250): an engine, a thread that names an agent,
 * and a real process on the other end of the pipe. The process is
 * `test/fakeAcpAgent.mjs`, which speaks enough of the protocol to answer a
 * prompt, stream text, report a tool call, ask for a permission and keep a
 * plan, so each case here goes through the same JSON-RPC a real agent sends.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type SpawnOptions } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { ApprovalItem, MachineInfo, Project, Thread, TimelineItem, ToolCallItem } from "@covey/protocol";
import { acpBackend } from "./acpBackend.js";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";

/**
 * The thread's id. The fake agent carries it in its environment with covey's
 * `COVEY_AGENT` mark, so a test in another file that archives a thread named
 * `t1` would find this agent on the real `/proc` and stop it.
 */
const T1 = `acp-${randomUUID()}`;

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fakeAcpAgent.mjs");

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, claudeCodeVersion: "1.0.0", capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude", "acp"] },
  settings: { defaultModel: "opus", defaultPermissionMode: null, defaultStreaming: null },
};

/** One request as the fake agent logged it. The params are whatever covey sent. */
type Params = Record<string, unknown> & {
  prompt: { type: string; text?: string }[];
  systemPrompt: { mode: string; content: { text: string }[] };
  modeId: string; configId: string; value: string; sessionId: string;
};
interface Request { method: string; params: Params }

interface Setup {
  db: Db;
  engine: Engine;
  dir: string;
  /** Every request the agent received, in order. */
  requests(): Request[];
  send(text: string): Promise<string>;
  items(): TimelineItem[];
  thread(): Thread;
  cleanup(): void;
}

async function until(what: string, ok: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function setup(fake: Record<string, unknown> = {}, opts: { model?: string; installed?: boolean; dir?: string } = {}): Setup {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "covey-acp-"));
  const log = join(dir, "agent.log");
  const db = new Db(dir);
  if (!db.getProject("p1")) {
    db.putProject({
      id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: null, kind: "local", localId: "notes",
      defaultModel: "sonnet", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    } as Project);
    db.putThread({
      id: T1, projectId: "p1", title: T1, provider: "acp", agent: "fake", sessionId: "sess-t1", model: opts.model ?? null,
      permissionMode: "default", branch: null, worktreePath: null, status: "idle", lastError: null,
      pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
      pinnedAt: null, movedTo: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    } as Thread);
  }
  const backend = acpBackend(db, "fake", {
    spec: { id: "fake", name: "Fake", command: "fake-acp", args: [FAKE] },
    find: () => (opts.installed === false ? null : process.execPath),
    cancelGraceMs: 200,
    spawn: ((cmd: string, args: string[], o: SpawnOptions) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_ACP: JSON.stringify(fake), FAKE_ACP_LOG: log } })) as typeof spawn,
  });
  const engine = new Engine(db, { ...MACHINE }, { agentBackend: () => backend, plugins: ["/srv/covey/plugin"] });
  return {
    db, engine, dir,
    // The agent may be mid-write: only a line that ended with a newline is whole.
    requests: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).filter(Boolean).map((l) => JSON.parse(l)) : []),
    async send(text) {
      const turnId = randomUUID();
      await engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: T1, turnId, text });
      return turnId;
    },
    items: () => db.listItems(T1, 500).items,
    thread: () => db.getThread(T1)!,
    cleanup() { engine.shutdown(); if (!opts.dir) rmSync(dir, { recursive: true, force: true }); },
  };
}

const finished = (s: Setup) => () => s.thread().latestTurn?.state !== undefined && s.thread().latestTurn!.state !== "running";

test("a turn goes to the agent as a prompt, and its reply comes back as items", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.send("hello there");
  await until("the turn to end", finished(s));
  const thread = s.thread();
  assert.equal(thread.latestTurn!.state, "completed");
  // ACP reports no token counts, so the turn has none.
  assert.equal(thread.latestTurn!.inputTokens, undefined);
  const reply = s.items().find((i) => i.kind === "assistant");
  assert.equal(reply && "text" in reply ? reply.text : null, "echo: hello there");
  assert.ok(s.items().some((i) => i.kind === "thinking" && i.text === "thinking"));
  const methods = s.requests().map((r) => r.method);
  assert.deepEqual(methods.slice(0, 3), ["initialize", "session/new", "session/prompt"]);
  // The agent's `/` commands reach the thread's menu.
  await until("the commands", () => (s.db.threadCommands(T1) ?? []).some((c) => c.name === "init"));
});

test("the preamble goes in front of the first prompt when the agent has no system prompt to append to", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.send("one");
  await until("the first turn", finished(s));
  await s.send("two");
  await until("the second turn", () => s.requests().filter((r) => r.method === "session/prompt").length === 2 && finished(s)());
  const prompts = s.requests().filter((r) => r.method === "session/prompt").map((r) => r.params.prompt.map((b) => b.text).join("\n"));
  assert.match(prompts[0]!, /SKILL\.md/);
  // One text block, with a blank line between the preamble and the message,
  // because an agent may join separate blocks with nothing between them.
  const first = s.requests().find((r) => r.method === "session/prompt")!.params.prompt;
  assert.equal(first.length, 1);
  assert.match(first[0]!.text ?? "", /SKILL\.md\.?\n\none$|read that file\.\n\none$/);
  assert.match(prompts[0]!, /one$/);
  assert.equal(prompts[1], "two");
});

test("the preamble goes as the system prompt when the agent offers one", async (t) => {
  const s = setup({ systemPrompt: true });
  t.after(s.cleanup);
  await s.send("one");
  await until("the turn", finished(s));
  const created = s.requests().find((r) => r.method === "session/new")!;
  assert.equal(created.params.systemPrompt.mode, "append");
  assert.match(created.params.systemPrompt.content[0]!.text, /\/srv\/covey\/plugin\/skills\/covey\/SKILL\.md/);
  const prompt = s.requests().find((r) => r.method === "session/prompt")!;
  assert.deepEqual(prompt.params.prompt, [{ type: "text", text: "one" }]);
});

test("a permission request is an approval, and the reader's answer picks the agent's option", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.send("tool please");
  await until("the approval", () => s.items().some((i) => i.kind === "approval" && i.status === "pending"));
  const approval = s.items().find((i): i is ApprovalItem => i.kind === "approval")!;
  assert.equal(approval.summary, "Run ls");
  assert.equal(s.thread().status, "waiting");
  // "Always" is offered because the agent offers it, and picking it picks the agent's option.
  assert.equal(approval.suggestions.length, 1);
  await s.engine.dispatch({ commandId: randomUUID(), type: "approval.respond", threadId: T1, requestId: approval.requestId, behavior: "allow", updatedPermissions: approval.suggestions });
  await until("the turn", finished(s));
  const tool = s.items().find((i): i is ToolCallItem => i.kind === "tool" && i.toolUseId === "call-1")!;
  assert.equal(tool.status, "completed");
  assert.equal(tool.output, "outcome always");
  assert.equal(tool.input && (tool.input as { command: string }).command, "ls");
  assert.equal(s.items().find((i) => i.kind === "approval")!.status, "allowed");
});

test("covey answers for the agent in a mode the agent does not have", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.engine.dispatch({ commandId: randomUUID(), type: "thread.setPermissionMode", threadId: T1, mode: "bypassPermissions" });
  await s.send("tool please");
  await until("the turn", finished(s));
  assert.equal(s.items().filter((i) => i.kind === "approval").length, 0);
  const tool = s.items().find((i): i is ToolCallItem => i.kind === "tool" && i.toolUseId === "call-1")!;
  assert.equal(tool.output, "outcome yes");
});

test("a mode the agent has goes to the agent", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.engine.dispatch({ commandId: randomUUID(), type: "thread.setPermissionMode", threadId: T1, mode: "plan" });
  await s.send("hi");
  await until("the turn", finished(s));
  const set = s.requests().find((r) => r.method === "session/set_mode");
  assert.equal(set?.params.modeId, "plan");
});

test("the plan is one row, ticked off as the agent works", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.send("plan it");
  await until("the turn", finished(s));
  const plan = s.items().filter((i): i is ToolCallItem => i.kind === "tool" && i.toolName === "Plan");
  assert.equal(plan.length, 1);
  assert.equal(plan[0]!.output, "[x] one\n[x] two");
  assert.equal(plan[0]!.status, "completed");
});

test("the thread's own model goes to the agent, and the project's Claude default does not", async (t) => {
  const s = setup({}, { model: "openrouter/qwen/qwen3-coder" });
  t.after(s.cleanup);
  await s.send("hi");
  await until("the turn", finished(s));
  const set = s.requests().find((r) => r.method === "session/set_config_option");
  assert.deepEqual({ configId: set?.params.configId, value: set?.params.value }, { configId: "model", value: "openrouter/qwen/qwen3-coder" });

  const other = setup();
  t.after(other.cleanup);
  await other.send("hi");
  await until("the turn", finished(other));
  // The project says `sonnet` and the machine says `opus`; neither is this agent's.
  assert.equal(other.requests().some((r) => r.method === "session/set_config_option"), false);
});

test("an esc cancels the prompt and leaves the session for the next turn", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.send("wait for it");
  await until("the prompt", () => s.requests().some((r) => r.method === "session/prompt"));
  await s.engine.dispatch({ commandId: randomUUID(), type: "turn.interrupt", threadId: T1 });
  await until("the cancel", () => s.requests().some((r) => r.method === "session/cancel"));
  await s.send("again");
  await until("the second turn", () => s.items().some((i) => i.kind === "assistant" && i.text === "echo: again"));
  assert.equal(s.requests().filter((r) => r.method === "initialize").length, 1);
});

test("a released session loads the agent's own session again, and paints none of its history", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "covey-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = setup({ loadSession: true }, { dir });
  await first.send("one");
  await until("the first turn", finished(first));
  const created = first.requests().find((r) => r.method === "session/new")!;
  first.cleanup();
  const id = (first.db.loadTranscript(T1, "sess-t1", "") ?? []).at(-1)?.acpSessionId;
  assert.match(String(id), /^fake-/);

  const second = setup({ loadSession: true }, { dir });
  t.after(second.cleanup);
  await second.send("two");
  await until("the second turn", () => second.items().some((i) => i.kind === "assistant" && i.text === "echo: two"));
  const load = second.requests().find((r) => r.method === "session/load");
  assert.equal(load?.params.sessionId, id);
  assert.ok(created);
  assert.equal(second.items().some((i) => i.kind === "assistant" && i.text === "history"), false);
  // A loaded session already read the preamble.
  const last = second.requests().filter((r) => r.method === "session/prompt").at(-1)!;
  assert.deepEqual(last.params.prompt, [{ type: "text", text: "two" }]);
});

test("an agent that is not installed fails the turn with the command covey looked for", async (t) => {
  const s = setup({}, { installed: false });
  t.after(s.cleanup);
  await s.send("hi");
  await until("the turn", finished(s));
  assert.equal(s.thread().latestTurn!.state, "error");
  const err = s.items().find((i) => i.kind === "error");
  assert.match(err && "text" in err ? err.text : "", /Fake is not installed on this machine: covey looks for `fake-acp`/);
});

test("an agent that wants a login says so, and names its own flow", async (t) => {
  const s = setup({ authRequired: true });
  t.after(s.cleanup);
  await s.send("hi");
  await until("the turn", finished(s));
  const err = s.items().find((i) => i.kind === "error");
  assert.match(err && "text" in err ? err.text : "", /Fake is not logged in on this machine .*fake login/);
});

test("a thread can be made on an agent this machine knows, and on no other", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "covey-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new Db(dir);
  db.putProject({
    id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: null, kind: "local", localId: "notes",
    defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Project);
  const engine = new Engine(db, { ...MACHINE }, {});
  t.after(() => engine.shutdown());
  await engine.dispatch({ commandId: randomUUID(), type: "thread.create", projectId: "p1", threadId: "t9", sessionId: "s9", agent: "opencode" });
  assert.deepEqual({ provider: db.getThread("t9")!.provider, agent: db.getThread("t9")!.agent }, { provider: "acp", agent: "opencode" });
  await assert.rejects(
    engine.dispatch({ commandId: randomUUID(), type: "thread.create", projectId: "p1", threadId: "t8", sessionId: "s8", agent: "nobody" }),
    (e: unknown) => e instanceof EngineError && e.code === "unsupported" && /nobody/.test(e.message),
  );
  assert.equal(db.getThread("t8"), null);
});

test("a model put on the project leaves an ACP thread's own model in place", async (t) => {
  const s = setup({}, { model: "openrouter/qwen/qwen3-coder" });
  t.after(s.cleanup);
  await s.send("hi");
  await until("the turn", finished(s));
  await s.engine.dispatch({ commandId: randomUUID(), type: "model.apply", scope: "project", projectId: "p1", model: "opus" });
  await s.engine.dispatch({ commandId: randomUUID(), type: "model.apply", scope: "machine", model: "sonnet" });
  // The project's and the machine's models are Claude's, and an ACP thread
  // never follows them, so taking its own away would leave it on nothing.
  assert.equal(s.thread().model, "openrouter/qwen/qwen3-coder");
});

test("an agent that ignores a cancel holds the next message for the grace and no longer", async (t) => {
  const s = setup({ deaf: true });
  t.after(s.cleanup);
  await s.send("wait for it");
  await until("the prompt", () => s.requests().some((r) => r.method === "session/prompt"));
  await s.engine.dispatch({ commandId: randomUUID(), type: "turn.interrupt", threadId: T1 });
  await s.send("again");
  await until("the second turn", () => s.items().some((i) => i.kind === "assistant" && i.text === "echo: again"));
  assert.ok(s.items().some((i) => i.kind === "note" && /did not answer the cancel/.test(i.text)));
});

test("the agent's own process carries covey's mark, so an archive finds its tool calls", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.send("hi");
  await until("the turn", finished(s));
  const pid = (s.engine as unknown as { sessions: Map<string, { pid?: number | null }> }).sessions.get(T1)?.pid;
  assert.ok(pid);
  if (process.platform === "linux") {
    const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    assert.ok(env.includes("COVEY_AGENT=fake-acp"));
    assert.ok(env.includes(`COVEY_THREAD_ID=${T1}`));
  }
});
