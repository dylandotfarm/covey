import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sharedEnv } from "./sharedFiles.js";
import type { ApprovalItem, Attachment, PermissionMode, QuestionItem, TimelineItem, TurnUsage } from "@covey/protocol";
import type { AgentSession, AgentSessionParams, ApprovalAnswer, SessionSink } from "./agentSession.js";
import { ADMIN_KEY_ENV, withoutAdminKey } from "./chat.js";
import { AGENT_MARK } from "./threadProcesses.js";
import { RpcError, RpcPeer, METHOD_NOT_FOUND } from "./acpRpc.js";
import {
  ACP_PROTOCOL_VERSION, AUTH_REQUIRED, agentModeFor, approvalItem, autoAnswer, blockText, commandInfos, currentModel, modelChoice,
  permissionOutcome, planText, promptBlocks, toolItem,
  type AcpConfigOption, type AcpContentBlock, type AcpInitializeResponse, type AcpModeState, type AcpPermissionOutcome,
  type AcpPermissionRequest, type AcpSessionResponse, type AcpSessionUpdate, type AcpStopReason, type AcpToolCall,
} from "./acpMap.js";

/** What an ACP session needs beyond the engine's own parameters. */
export interface AcpSessionOptions {
  /** The agent's name, for the reader: `OpenCode`. */
  name: string;
  /** The binary to start, or `null` when it is not on this machine. */
  binary: string | null;
  /** The command covey looked for, to name it when it is missing. */
  command: string;
  args: string[];
  /** The environment that selects the model, for an agent that reads it there. */
  modelEnv?: (model: string) => Record<string, string>;
  /** The agent's own session id from the last session of this thread. */
  savedSessionId: string | null;
  /** Record the agent's session id, so a later session can load it. */
  saveSessionId(id: string): void;
  /** How the process starts. A test hands in a stand-in. */
  spawn?: typeof spawnProcess;
  /** `CANCEL_GRACE_MS`, shorter in a test. */
  cancelGraceMs?: number;
}

/**
 * How long the next message waits for the agent to answer a cancel. An agent
 * that ignores `session/cancel` would otherwise hold every later turn, and
 * the session, for good.
 */
export const CANCEL_GRACE_MS = 10_000;

const NO_USAGE: TurnUsage = {
  inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0, byModel: [],
};

interface Pending {
  item: ApprovalItem;
  request: AcpPermissionRequest;
  resolve: (o: AcpPermissionOutcome) => void;
}

/** The text block the agent is writing now. Anything else closes it. */
interface OpenBlock { id: string; kind: "assistant" | "thinking"; text: string }

/**
 * Drives one agent over the Agent Client Protocol for one thread (#250): the
 * ACP backend's `AgentSession`.
 *
 * The agent is a long-lived process with JSON-RPC on its stdio. Covey asks it
 * for a session and sends each turn as `session/prompt`; the agent streams
 * `session/update` notifications back and asks covey's reader for a
 * permission with `session/request_permission`. Every update becomes a
 * timeline item through `sink`, as a Claude session's messages do.
 */
export class AcpSession implements AgentSession {
  running = false;
  activeTurnId: string | null = null;
  private child: ChildProcess | null = null;
  private rpc: RpcPeer | null = null;
  private ready: Promise<void> | null = null;
  private acpId: string | null = null;
  private init: AcpInitializeResponse | null = null;
  private modes: AcpModeState | null = null;
  private config: AcpConfigOption[] | null = null;
  private pending = new Map<string, Pending>();
  private open: OpenBlock | null = null;
  private plan: { id: string; createdAt: string } | null = null;
  /** Messages folded into the turn in flight, sent when its prompt returns. */
  private folded: AcpContentBlock[][] = [];
  /** The preamble still has to go in front of the first prompt. */
  private preambleDue = false;
  /** The agent is replaying a loaded session; its updates are history. */
  private replaying = false;
  /** The prompts in flight, whoever's turn each is. A cancelled prompt the
   *  agent never answered leaves this set after `CANCEL_GRACE_MS`. */
  private inFlight = new Set<symbol>();
  private stderrTail = "";
  /** The turns in order. A prompt waits for the one before it, because a
   *  cancelled prompt can still be answering when the next message comes. */
  private chain: Promise<void> = Promise.resolve();

  constructor(private params: AgentSessionParams, private sink: SessionSink, private opts: AcpSessionOptions) {}

  get busy(): boolean { return this.activeTurnId !== null || this.inFlight.size > 0 || this.pending.size > 0; }
  get owes(): boolean { return this.pending.size > 0; }
  get pid(): number | null { return this.child?.pid ?? null; }

  start(): void {
    this.running = true;
    this.sink.onStatus("starting");
    this.ready = this.connect();
    // A failed start is reported by the turn that waits on it, or here when
    // no turn does, and the session is then not running, so the engine
    // starts a new one for the next message.
    this.ready.catch((e) => { this.running = false; if (!this.activeTurnId) this.sink.onStatus("error", messageOf(e)); });
  }

  sendTurn(turnId: string, text: string, attachments: Attachment[] = []): void {
    this.activeTurnId = turnId;
    this.sink.onStatus("running");
    const blocks = this.blocks(text, attachments);
    this.chain = this.chain.then(() => this.runTurn(turnId, blocks));
  }

  /** ACP takes no message into a prompt in flight, so a folded message goes
   *  as the next prompt of the same covey turn. */
  foldIntoTurn(text: string, attachments: Attachment[] = []): void {
    this.folded.push(this.blocks(text, attachments));
  }

  async interrupt(): Promise<void> {
    if (this.acpId) this.rpc?.notify("session/cancel", { sessionId: this.acpId });
    this.failPending();
    this.folded = [];
    this.closeOpen();
    this.activeTurnId = null;
    this.sink.onStatus("interrupted");
    if (this.inFlight.size) this.chain = Promise.race([this.chain, this.cancelGrace([...this.inFlight])]);
  }

  private graceMs(): number { return this.opts.cancelGraceMs ?? CANCEL_GRACE_MS; }

  /** Resolve after the grace, and stop counting a prompt the agent never closed. */
  private cancelGrace(cancelled: symbol[]): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(() => {
        if (cancelled.some((p) => this.inFlight.delete(p))) {
          this.note("warning", `${this.opts.name} did not answer the cancel within ${this.graceMs() / 1000} seconds, so covey goes on without that answer.`);
        }
        resolve();
      }, this.graceMs()).unref();
    });
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.params.permissionMode = mode;
    this.params.permissionModeExplicit = true;
    if (this.acpId) await this.applyMode().catch(() => {});
  }

  async setModel(model: string | null): Promise<void> {
    const was = this.params.model;
    this.params.model = model;
    if (!this.acpId || !model || model === was) return;
    if (this.opts.modelEnv) this.note("info", `${this.opts.name} reads its model when a session starts, so ${model} takes effect at this thread's next session.`);
    else await this.applyModel(model).catch((e) => this.note("warning", `${this.opts.name} kept its own model: ${messageOf(e)}`));
  }

  setStreaming(streaming: boolean): void { this.params.streaming = streaming; }

  async backgroundTasks(): Promise<boolean> {
    throw new Error(`${this.opts.name} cannot send a tool call to the background`);
  }

  stop(): void {
    this.running = false;
    this.failPending();
    this.rpc?.close(new Error("session stopped"));
    this.child?.kill("SIGTERM");
    this.child = null;
  }

  pendingItem(requestId: string): ApprovalItem | QuestionItem | null {
    return this.pending.get(requestId)?.item ?? null;
  }

  answer(requestId: string, answer: ApprovalAnswer): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    const decidedAt = this.sink.now();
    this.sink.upsertItem({ ...p.item, status: answer.behavior === "allow" ? "allowed" : "denied", decidedAt, updatedAt: decidedAt });
    p.resolve(permissionOutcome(p.request.options, answer));
    if (this.activeTurnId) this.sink.onStatus("running");
    return true;
  }

  // ---- the process and the handshake ---------------------------------------

  private launch(): RpcPeer {
    if (!this.opts.binary) throw new Error(`${this.opts.name} is not installed on this machine: covey looks for \`${this.opts.command}\` on the PATH`);
    const model = this.params.model;
    const child = (this.opts.spawn ?? spawnProcess)(this.opts.binary, this.opts.args, {
      cwd: this.params.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      // The same environment a Claude session gets (`claude.ts`): the
      // daemon's own, the thread's secrets, then covey's names, which no
      // secret may take.
      env: {
        ...withoutAdminKey(process.env),
        ...(model && this.opts.modelEnv ? this.opts.modelEnv(model) : {}),
        ...this.params.secrets,
        COVEY_THREAD_ID: this.params.threadId,
        COVEY_PROJECT_ID: this.params.projectId,
        ...sharedEnv(this.params.sharedFolders ?? []),
        // Every tool call inherits this, so an archive can find what the
        // agent left running (`threadProcesses.ts`).
        [AGENT_MARK]: this.opts.command,
        ...(this.params.adminKey ? { [ADMIN_KEY_ENV]: this.params.adminKey } : {}),
      },
    });
    this.child = child;
    // A write to an agent that has gone is an EPIPE, which must not take the
    // daemon with it; the exit handler reports the agent's going.
    child.stdin?.on("error", () => {});
    const rpc = new RpcPeer((line) => child.stdin?.write(line), {
      onRequest: (method, p) => this.onRequest(method, p),
      onNotification: (method, p) => this.onNotification(method, p),
    });
    child.stdout?.setEncoding("utf8").on("data", (d: string) => rpc.feed(d));
    child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-2000);
      if (process.env.COVEY_DEBUG) process.stderr.write(`[${this.opts.command} ${this.params.threadId.slice(0, 8)}] ${d}`);
    });
    child.on("error", (e) => this.exited(e.message));
    child.on("exit", (code, signal) => this.exited(`${this.opts.name} exited${code !== null ? ` with code ${code}` : ` on ${signal}`}`));
    this.rpc = rpc;
    return rpc;
  }

  /** The process went. A turn in flight fails with the reason. */
  private exited(why: string): void {
    if (!this.running) return;
    this.running = false;
    const tail = this.stderrTail.trim().split("\n").slice(-3).join("\n");
    this.rpc?.close(new Error(tail ? `${why}: ${tail}` : why));
    this.failPending();
  }

  private async connect(): Promise<void> {
    const rpc = this.launch();
    this.init = await rpc.request<AcpInitializeResponse>("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "covey", version: "1" },
    });
    const caps = this.init.agentCapabilities ?? {};
    const preamble = this.params.systemPromptAppend;
    const systemPrompt = preamble && caps.sessionCapabilities?.systemPrompt ? { systemPrompt: { mode: "append", content: [{ type: "text", text: preamble }] } } : {};
    const res = await this.openSession(rpc, caps.loadSession === true, systemPrompt);
    // An agent with no system prompt of its own to append to reads the
    // preamble in front of the first message of a session it did not load.
    this.preambleDue = !!preamble && !("systemPrompt" in systemPrompt) && !res.loaded;
    this.modes = res.modes ?? null;
    this.config = res.configOptions ?? null;
    if (this.params.model) await this.applyModel(this.params.model).catch((e) => this.note("warning", `${this.opts.name} kept its own model: ${messageOf(e)}`));
    if (this.params.permissionModeExplicit || this.params.permissionMode !== "default") await this.applyMode().catch(() => {});
    this.sink.onSessionInit({
      model: currentModel(this.config) ?? this.params.model ?? "",
      version: this.init.agentInfo?.version ?? "",
      permissionMode: this.params.permissionMode,
    });
  }

  /**
   * Load the agent's own session of this thread when it can, so a session
   * covey released picks the conversation up again; otherwise start a new
   * one, and say so when there was one to lose.
   */
  private async openSession(rpc: RpcPeer, canLoad: boolean, systemPrompt: object): Promise<AcpSessionResponse & { loaded: boolean }> {
    const saved = this.opts.savedSessionId;
    const where = { cwd: this.params.cwd, mcpServers: [], ...systemPrompt };
    if (saved && canLoad) {
      this.replaying = true;
      try {
        const res = await rpc.request<AcpSessionResponse>("session/load", { sessionId: saved, ...where });
        this.acpId = saved;
        return { ...res, loaded: true };
      } catch (e) {
        if (e instanceof RpcError && e.code === AUTH_REQUIRED) throw this.loginError(e);
        this.note("warning", `${this.opts.name} could not load this thread's earlier session (${messageOf(e)}), so it starts a new one without what was said before.`);
      } finally {
        this.replaying = false;
      }
    } else if (saved) {
      this.note("warning", `${this.opts.name} cannot load an earlier session, so this thread's session starts again without what was said before.`);
    }
    const res = await rpc.request<AcpSessionResponse>("session/new", where).catch((e) => {
      throw e instanceof RpcError && e.code === AUTH_REQUIRED ? this.loginError(e) : e;
    });
    if (!res.sessionId) throw new Error(`${this.opts.name} answered session/new with no session id`);
    this.acpId = res.sessionId;
    this.opts.saveSessionId(res.sessionId);
    return { ...res, loaded: false };
  }

  private loginError(e: RpcError): Error {
    const ways = (this.init?.authMethods ?? []).map((m) => m.name).join(", ");
    return new Error(`${this.opts.name} is not logged in on this machine (${e.message}). Log in with its own flow${ways ? ` (${ways})` : ""}, for example \`!${this.opts.command} auth login\`.`);
  }

  private async applyModel(model: string): Promise<void> {
    // An agent that reads its model from the environment took it at the start.
    if (this.opts.modelEnv) return;
    const choice = modelChoice(this.config, model);
    if ("refused" in choice) {
      this.note("warning", `${this.opts.name} keeps its own model, because ${choice.refused}.`);
      return;
    }
    await this.rpc!.request("session/set_config_option", { sessionId: this.acpId, configId: choice.configId, value: choice.value });
  }

  private async applyMode(): Promise<void> {
    const id = agentModeFor(this.params.permissionMode, this.modes);
    if (id && id !== this.modes?.currentModeId) {
      await this.rpc!.request("session/set_mode", { sessionId: this.acpId, modeId: id });
      if (this.modes) this.modes.currentModeId = id;
    }
  }

  // ---- turns ---------------------------------------------------------------

  private blocks(text: string, attachments: Attachment[]): AcpContentBlock[] {
    const images = this.init?.agentCapabilities?.promptCapabilities?.image ?? false;
    return promptBlocks(text, attachments, this.params.cwd, images);
  }

  private async runTurn(turnId: string, first: AcpContentBlock[]): Promise<void> {
    let stop: AcpStopReason = "end_turn";
    try {
      await this.ready;
      const blocks = this.preambleDue ? withPreamble(this.params.systemPromptAppend!, first) : first;
      this.preambleDue = false;
      stop = await this.prompt(blocks);
      // A message folded in while the agent worked goes next, in the same turn.
      while (stop !== "cancelled" && this.folded.length && this.activeTurnId === turnId) stop = await this.prompt(this.folded.shift()!);
    } catch (e) {
      if (this.activeTurnId !== turnId) return;
      const text = messageOf(e);
      this.closeOpen();
      this.activeTurnId = null;
      this.sink.upsertItem({ id: `err:${randomUUID()}`, threadId: this.params.threadId, turnId, seq: 0, createdAt: this.sink.now(), updatedAt: this.sink.now(), kind: "error", text });
      this.sink.onTurnComplete({ usage: NO_USAGE, isError: true, result: text, userMessageUuid: null });
      return;
    }
    // An interrupt already closed this turn, and the engine has moved on.
    if (this.activeTurnId !== turnId) return;
    const last = this.closeOpen();
    this.activeTurnId = null;
    const failed = stop === "refusal";
    if (failed) this.note("warning", `${this.opts.name} refused to go on with this turn.`);
    if (stop === "max_tokens" || stop === "max_turn_requests") this.note("warning", `${this.opts.name} stopped this turn at its own limit (${stop}).`);
    this.sink.onTurnComplete({ usage: NO_USAGE, isError: failed, result: last ?? "", userMessageUuid: null });
  }

  private async prompt(blocks: AcpContentBlock[]): Promise<AcpStopReason> {
    const token = Symbol("prompt");
    this.inFlight.add(token);
    try {
      const res = await this.rpc!.request<{ stopReason: AcpStopReason }>("session/prompt", { sessionId: this.acpId, prompt: blocks });
      return res?.stopReason ?? "end_turn";
    } finally {
      this.inFlight.delete(token);
    }
  }

  // ---- what the agent says --------------------------------------------------

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (method === "session/request_permission") return { outcome: await this.askPermission(params as AcpPermissionRequest) };
    throw new RpcError(METHOD_NOT_FOUND, `covey does not offer ${method}`);
  }

  private askPermission(req: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    // Covey's own permission mode, for an agent with no mode that means it.
    const auto = agentModeFor(this.params.permissionMode, this.modes) ? null : autoAnswer(this.params.permissionMode, req.toolCall.kind);
    if (auto) return Promise.resolve(permissionOutcome(req.options, { behavior: auto }));
    if (!this.activeTurnId && !this.inFlight.size) return Promise.resolve({ outcome: "cancelled" });
    const requestId = randomUUID();
    const now = this.sink.now();
    this.closeOpen();
    const item = approvalItem(req, requestId, { id: `req:${requestId}`, threadId: this.params.threadId, turnId: this.activeTurnId, seq: 0, createdAt: now, updatedAt: now });
    return new Promise((resolve) => {
      this.pending.set(requestId, { item, request: req, resolve });
      this.sink.upsertItem(item);
      this.sink.onStatus("waiting");
    });
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== "session/update" || this.replaying) return;
    const u = (params as { update?: AcpSessionUpdate }).update;
    if (u) this.onUpdate(u);
  }

  private onUpdate(u: AcpSessionUpdate): void {
    switch (u.sessionUpdate) {
      case "agent_message_chunk": return this.chunk("assistant", blockText((u as { content: AcpContentBlock }).content));
      case "agent_thought_chunk": return this.chunk("thinking", blockText((u as { content: AcpContentBlock }).content));
      case "tool_call":
      case "tool_call_update": return this.tool(u as AcpToolCall);
      case "plan": return this.planUpdate((u as { entries: { content: string; status: string }[] }).entries);
      case "available_commands_update": return this.sink.onCommands(commandInfos((u as { availableCommands: { name: string }[] }).availableCommands));
      case "current_mode_update": if (this.modes) this.modes.currentModeId = (u as { currentModeId: string }).currentModeId; return;
      case "config_option_update": this.config = (u as { configOptions: AcpConfigOption[] }).configOptions; return;
      default: return;
    }
  }

  private base(id: string, createdAt = this.sink.now()) {
    return { id, threadId: this.params.threadId, turnId: this.activeTurnId, seq: 0, createdAt, updatedAt: this.sink.now() };
  }

  private chunk(kind: OpenBlock["kind"], text: string): void {
    if (!text) return;
    if (this.open?.kind !== kind) {
      this.closeOpen();
      this.open = { id: `acp:${randomUUID()}`, kind, text: "" };
    }
    this.open.text += text;
    if (this.params.streaming) this.sink.upsertItem(this.textItem(this.open, true), { streaming: true });
  }

  private textItem(b: OpenBlock, streaming: boolean): TimelineItem {
    return b.kind === "assistant"
      ? { ...this.base(b.id), kind: "assistant", text: b.text, streaming, model: currentModel(this.config) ?? this.params.model }
      : { ...this.base(b.id), kind: "thinking", text: b.text, streaming };
  }

  /** Write the text block the agent finished, and answer its text. */
  private closeOpen(): string | null {
    const b = this.open;
    if (!b) return null;
    this.open = null;
    this.sink.upsertItem(this.textItem(b, false));
    return b.kind === "assistant" ? b.text : null;
  }

  private tool(call: AcpToolCall): void {
    this.closeOpen();
    const prior = this.sink.getItemByToolUse(call.toolCallId);
    const id = prior?.id ?? `acp:${randomUUID()}`;
    this.sink.upsertItem(toolItem(call, prior, this.base(id)));
  }

  /** The agent's plan is one row per turn, rewritten as the agent ticks it off. */
  private planUpdate(entries: { content: string; status: string }[]): void {
    this.closeOpen();
    if (!this.plan) this.plan = { id: `acp:plan:${randomUUID()}`, createdAt: this.sink.now() };
    const done = entries.every((e) => e.status === "completed");
    this.sink.upsertItem({
      ...this.base(this.plan.id, this.plan.createdAt), kind: "tool", toolUseId: this.plan.id, toolName: "Plan", input: { entries },
      summary: `Plan: ${entries.filter((e) => e.status === "completed").length} of ${entries.length} done`,
      status: done ? "completed" : "running", output: planText(entries), isError: false, parentToolUseId: null, durationMs: null,
    });
    if (done) this.plan = null;
  }

  private note(tone: "info" | "warning", text: string): void {
    this.sink.upsertItem({ ...this.base(`note:${randomUUID()}`), kind: "note", tone, text });
  }

  private failPending(): void {
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      this.sink.upsertItem({ ...p.item, status: "expired", updatedAt: this.sink.now() });
      p.resolve({ outcome: "cancelled" });
    }
  }
}

/**
 * The preamble in front of the message, in the message's own text block. An
 * agent may join separate text blocks with nothing between them (OpenCode
 * does), which ran the preamble's last sentence into the reader's first.
 */
function withPreamble(preamble: string, blocks: AcpContentBlock[]): AcpContentBlock[] {
  const at = blocks.findIndex((b) => b.type === "text");
  if (at < 0) return [{ type: "text", text: preamble }, ...blocks];
  return blocks.map((b, i) => (i === at && b.type === "text" ? { ...b, text: `${preamble}\n\n${b.text}` } : b));
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
