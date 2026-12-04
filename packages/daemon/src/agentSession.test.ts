/**
 * The engine talks to an agent through `AgentSession` and reads what the agent
 * can do from `AgentCapabilities` (#246). These cases drive the engine with a
 * backend that can do none of the optional things, and hold the simpler path
 * the engine takes for each flag that is false.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ApprovalItem, MachineInfo, Project, Thread, TurnUsage } from "@covey/protocol";
import type { AgentBackend, AgentCapabilities, AgentSession, AgentSessionParams, ApprovalAnswer, SessionSink } from "./agentSession.js";
import { CLAUDE_CAPABILITIES } from "./claudeBackend.js";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";

const NOTHING: AgentCapabilities = {
  resume: false, usage: false, plugins: false, models: false, backgroundTasks: false, credentials: false, usageLimit: false,
};

const USAGE: TurnUsage = {
  inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0, byModel: [],
};

/** A session that ends every turn with the result the test chose. */
class FakeSession implements AgentSession {
  running = false;
  activeTurnId: string | null = null;
  busy = false;
  owes = false;
  answers: { requestId: string; answer: ApprovalAnswer }[] = [];
  constructor(readonly params: AgentSessionParams, private sink: SessionSink, private result: () => { isError: boolean; result: string }) {}
  start() { this.running = true; this.sink.onStatus("starting"); this.sink.onSessionInit({ model: "m", version: "9.9.9", permissionMode: "default" }); }
  sendTurn(turnId: string) {
    this.activeTurnId = turnId;
    this.sink.onStatus("running");
    queueMicrotask(() => {
      this.activeTurnId = null;
      this.sink.onTurnComplete({ usage: { ...USAGE, inputTokens: 5 }, ...this.result(), userMessageUuid: null });
    });
  }
  foldIntoTurn() {}
  async interrupt() {}
  async setPermissionMode() {}
  async setModel() {}
  setStreaming() {}
  async backgroundTasks(): Promise<boolean> { throw new Error("never asked"); }
  stop() { this.running = false; }
  /** One approval waits, under `r1`. */
  pendingItem(requestId: string) { return requestId === "r1" ? ({ kind: "approval" } as ApprovalItem) : null; }
  answer(requestId: string, answer: ApprovalAnswer) { this.answers.push({ requestId, answer }); return requestId === "r1"; }
}

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, claudeCodeVersion: "1.0.0", capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };

function setup(capabilities: AgentCapabilities, result: () => { isError: boolean; result: string } = () => ({ isError: false, result: "ok" })) {
  const dir = mkdtempSync(join(tmpdir(), "covey-agent-"));
  const db = new Db(dir);
  db.putProject({
    id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: null,
    defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Project);
  db.putThread({
    id: "t1", projectId: "p1", title: "t1", provider: "claude", sessionId: "sess-t1", model: null,
    permissionMode: "default", branch: null, worktreePath: null, status: "idle", lastError: null,
    pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
    pinnedAt: null, movedTo: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Thread);
  // A transcript is on disk, so a backend that can resume would be told to.
  db.appendTranscript("t1", "sess-t1", "", [{ type: "user", uuid: "u1" }]);
  const sessions: FakeSession[] = [];
  const backend: AgentBackend = {
    name: "fake", capabilities,
    create: (params, sink) => { const s = new FakeSession(params, sink, result); sessions.push(s); return s; },
  };
  let modelReads = 0;
  const machine = { ...MACHINE };
  const engine = new Engine(db, machine, {
    backend, plugins: ["/srv/covey/plugin"],
    readModels: async () => { modelReads++; return null; },
  });
  return {
    db, engine, sessions, machine, modelReads: () => modelReads,
    async send() {
      await engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: "t1", turnId: randomUUID(), text: "hello" });
      await settle();
    },
    cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("a backend that can resume and takes a plugin is given both", async (t) => {
  const s = setup(CLAUDE_CAPABILITIES);
  t.after(s.cleanup);
  await s.send();
  assert.equal(s.sessions.length, 1);
  assert.equal(s.sessions[0]!.params.resume, true);
  assert.deepEqual(s.sessions[0]!.params.plugins, ["/srv/covey/plugin"]);
  assert.ok(s.sessions[0]!.params.systemPromptAppend);
  // The engine's redactor reaches the backend, for the transcript it writes.
  assert.deepEqual(s.sessions[0]!.params.redact({ a: 1 }), { a: 1 });
});

test("a backend that cannot resume or take a plugin starts fresh, and is told where the skill is", async (t) => {
  const s = setup(NOTHING);
  t.after(s.cleanup);
  await s.send();
  assert.equal(s.sessions.length, 1);
  const params = s.sessions[0]!.params;
  assert.equal(params.resume, false);
  assert.equal(params.plugins, undefined);
  // The preamble still goes, with the skill's file in place of the skill's
  // name, because an agent with no plugin cannot load a skill by name (#250).
  assert.match(params.systemPromptAppend ?? "", /covey thread/);
  assert.match(params.systemPromptAppend ?? "", /\/srv\/covey\/plugin\/skills\/covey\/SKILL\.md/);
});

test("a backend with no background tasks is refused by name, and never asked", async (t) => {
  const s = setup(NOTHING);
  t.after(s.cleanup);
  await s.send();
  await assert.rejects(
    s.engine.dispatch({ commandId: randomUUID(), type: "turn.background", threadId: "t1" }),
    (e: unknown) => e instanceof EngineError && e.code === "unsupported" && /fake/.test(e.message),
  );
});

test("a backend that reports no usage leaves the turn without figures", async (t) => {
  const s = setup(NOTHING);
  t.after(s.cleanup);
  await s.send();
  const turn = s.db.getThread("t1")!.latestTurn!;
  assert.equal(turn.state, "completed");
  assert.equal(turn.usage, undefined);
  assert.equal(turn.inputTokens, undefined);
});

test("a backend with no usage-limit or credential rules reads a refusal as an ordinary failure", async (t) => {
  const s = setup(NOTHING, () => ({ isError: true, result: "You've hit your limit · resets 3pm (UTC)\nOAuth token has been revoked (401)" }));
  t.after(s.cleanup);
  await s.send();
  const thread = s.db.getThread("t1")!;
  assert.equal(thread.latestTurn!.state, "error");
  assert.equal(thread.usageLimit ?? null, null);
  // No recovery dropped the session to start another.
  await settle();
  assert.equal(s.sessions.length, 1);
  assert.equal(s.sessions[0]!.running, true);
});

test("a backend that reports no models is never asked, and its version is not Claude Code's", async (t) => {
  const s = setup(NOTHING);
  t.after(s.cleanup);
  await s.send();
  await s.engine.refreshModels();
  assert.equal(s.modelReads(), 0);
  assert.equal(s.machine.claudeCodeVersion, "1.0.0");
});

test("an answer to an approval reaches the session through `answer`", async (t) => {
  const s = setup(NOTHING);
  t.after(s.cleanup);
  await s.send();
  await s.engine.dispatch({ commandId: randomUUID(), type: "approval.respond", threadId: "t1", requestId: "r1", behavior: "deny", message: "no" });
  assert.deepEqual(s.sessions[0]!.answers, [{ requestId: "r1", answer: { behavior: "deny", updatedPermissions: undefined, message: "no" } }]);
  // Nothing waits under another id, so the engine refuses before it answers.
  await assert.rejects(
    s.engine.dispatch({ commandId: randomUUID(), type: "approval.respond", threadId: "t1", requestId: "r2", behavior: "allow" }),
    (e: unknown) => e instanceof EngineError && e.code === "not_found",
  );
  assert.equal(s.sessions[0]!.answers.length, 1);
});
