import type { Options, Query, SDKMessage, SDKUserMessage, PermissionResult, PermissionMode as SdkPermissionMode } from "@anthropic-ai/claude-agent-sdk";
// The loader, not the package: one place decides which Claude Code this
// machine runs, and it binds the executable onto every query (`sdk.ts`).
import { query } from "./sdk.js";
import { randomUUID } from "node:crypto";
import { sharedEnv } from "./sharedFiles.js";
import type { SharedFolder, PermissionMode, TimelineItem, ToolBackground, ApprovalItem, QuestionItem, QuestionAsk, Attachment, ModelCounts, TurnUsage } from "@covey/protocol";
import { summariseTool } from "./toolSummary.js";
import { toCommandInfos } from "./slashCommands.js";
import { attachmentBlocks } from "./attachments.js";
import { ADMIN_KEY_ENV, CHAT_READ_RULES, withoutAdminKey } from "./chat.js";
import { withLoginHint } from "./auth.js";
import type { SessionStore } from "@anthropic-ai/claude-agent-sdk";
import type { AgentSession, ApprovalAnswer, SessionSink } from "./agentSession.js";

export type { SessionSink } from "./agentSession.js";

/** What a Claude session needs to start: the engine's own parameters, and the
 *  store its transcript lives in. */
export interface SessionParams {
  threadId: string;
  sessionId: string;
  cwd: string;
  model: string | null;
  permissionMode: PermissionMode;
  /** True once the user picked a mode for this thread, rather than inheriting
   *  the default resolved from their Claude settings. */
  permissionModeExplicit: boolean;
  /** True when a transcript for this session already exists (resume). */
  resume: boolean;
  /** Forward incremental text for this thread. Changeable while it runs. */
  streaming: boolean;
  sessionStore: SessionStore;
  additionalDirectories?: string[];
  /** Plugin directories for the session: the covey plugin, which carries the
   *  `/covey` skill. A plugin reaches a resumed session; a personal skill does
   *  not (see `plugin.ts`). */
  plugins?: string[];
  /** Text to append to Claude Code's own system prompt: `COVEY_PREAMBLE`, which
   *  tells the session it is a covey thread and to follow the skill. The engine
   *  sends it with the plugin and never without it. */
  systemPromptAppend?: string;
  /** The project the thread works in. It goes into the session's environment
   *  as `COVEY_PROJECT_ID`, for an agent that creates a thread to put it in
   *  the project it is working in. Nothing in covey reads it back. */
  projectId: string;
  /**
   * The thread's secrets (#126), which go into the session's environment so a
   * tool call reads `$STRIPE_KEY` the way it reads `$PATH`. The engine merges
   * the project's names with the thread's own before it gets here, and no name
   * covey sets itself can be one of these (`secretKeyError`).
   */
  secrets?: Record<string, string>;
  /** The shared folders of the thread (`sharedFiles.ts`): their paths go into
   *  the environment, and the session may read and write them. */
  sharedFolders?: SharedFolder[];
  /**
   * The daemon's admin key, for the covey chat's session alone (#247). It goes
   * into the environment as `COVEY_ADMIN_KEY`, which `covey admin` hands back
   * at `hello`. Every other session goes without, and a key the daemon itself
   * inherited is taken out of theirs.
   */
  adminKey?: string;
}

interface Pending {
  resolve: (r: PermissionResult) => void;
  item: ApprovalItem | QuestionItem;
  /** The tool's original input. Needed verbatim for AskUserQuestion, whose
   *  `updatedInput` must still satisfy the tool's own schema. */
  input: Record<string, unknown>;
}

/**
 * How a session reaches the SDK. Real sessions use `query`; a test hands in a
 * stand-in, so what this class does with the SDK's messages can be checked
 * without a Claude subprocess.
 */
export type QueryFactory = (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;

/**
 * Drives one Claude Code SDK session for one thread: the Claude backend's
 * `AgentSession`.
 *
 * The session is a long-lived subprocess fed by a streaming input queue, so
 * multiple turns reuse the same process. Every SDK message is translated into
 * TimelineItem upserts through `sink`.
 */
export class ClaudeSession implements AgentSession {
  private q: Query | null = null;
  private abort = new AbortController();
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private pending = new Map<string, Pending>();
  private currentTurnId: string | null = null;
  /**
   * task id → tool_use id. `task_started` is the only message that carries
   * both, and every later message about a task (backgrounded, finished) is
   * keyed by task id alone, so the mapping has to be kept here to find the
   * timeline row a notification belongs to.
   */
  private taskTools = new Map<string, string>();
  /**
   * Tasks that actually left the foreground. The CLI reports every task's
   * completion through `task_notification`, backgrounded or not, so without
   * this an ordinary tool call would be labelled as having run in the
   * background the moment it finished.
   */
  private backgrounded = new Set<string>();
  /**
   * The CLI has written something since its last result, so this process is
   * answering somebody right now.
   *
   * `currentTurnId` is covey's own bookkeeping, and the CLI can end a turn
   * covey never started: a resumed session is handed the notifications of the
   * tasks its predecessor left, answers those first, and reports a result for
   * them. covey reads that result as the end of its turn, and from there the
   * thread looks idle while the process works. Measured on 2026-09-24: a
   * resumed session reported a result 0.7 seconds in, wrote two more items,
   * and the credential sweep stopped it mid-answer (#151).
   *
   * So the output itself is the second half of `busy`. It says nothing about
   * whose work it is, which is the point — a process that is writing is a
   * process covey must not stop.
   *
   * It stays the second half even though that output now opens a turn
   * (`openUnpromptedTurn`, #156), because the two cover different moments: a
   * turn opens at the first line the CLI writes, and this holds the session
   * through an interrupt, whose turn covey closed before the CLI answered.
   */
  private answering = false;
  /**
   * An interrupt is in flight. The turn is over as far as covey is concerned,
   * but the CLI may still write the tail of it, and that output must not open
   * a turn of its own — esc would then leave the thread reading running. The
   * flag is cleared at the next result and at the next turn, so it cannot
   * stick and hide real work.
   */
  private interrupted = false;
  /**
   * Commands the session reported as bound to the terminal that runs the CLI.
   * The init message names them; `supportedCommands()` and the
   * `commands_changed` push both need them to filter their answer.
   */
  private terminalCommands: string[] = [];
  /**
   * Block state for the API message in flight, indexed by the block's place in
   * that message — the same number the `assistant` message for that block
   * resolves to. `done` marks a block the `assistant` message has already
   * written, whose text is authoritative.
   */
  /** The last text block of the turn, which an error result may repeat. */
  private lastProse: { id: string; text: string; turnId: string | null } | null = null;
  private blocks: { itemId: string; kind: "text" | "thinking" | "tool"; text: string; json: string; done?: boolean; toolName?: string; toolUseId?: string }[] = [];
  /** The API message the stream is inside, from `message_start`. */
  private streamMessageId: string | null = null;
  /** How many blocks of one API message the `assistant` messages have named. */
  private ordinals = { messageId: "", n: 0 };
  private turnStartedAt = Date.now();
  /**
   * The last result's `modelUsage`, which the SDK reports as a running total
   * for the whole session rather than for the turn. The next result is
   * differenced against this, so each turn gets what it alone spent.
   */
  private usageBase: Record<string, ModelUsageLike> = {};

  constructor(private params: SessionParams, private sink: SessionSink, private spawn: QueryFactory = query) {}

  get running(): boolean {
    return this.q !== null && !this.closed;
  }
  get activeTurnId(): string | null {
    return this.currentTurnId;
  }
  /**
   * True while the session owes somebody an answer: a turn is in flight, a
   * tool approval or a question stands in front of the user, or a background
   * task still runs. Such a session is never released for idleness, however
   * long the user takes to read it.
   *
   * A session that is writing counts too, whatever covey thinks its turn is
   * doing; `answering` says why.
   *
   * A background task counts because the thread looks idle while it runs. The
   * turn that started the task ended, so the status says idle and no turn is
   * in flight, but the work is a child of this subprocess and only this
   * subprocess receives the `task_notification` that ends it. To release the
   * session is to kill the work and leave the tool row reading "running" for
   * ever (measured: a `sleep 100` in the background died with the session and
   * its output file was never written). A task that never reports therefore
   * holds its session — which is the right trade: 250 MB costs less than the
   * build the user waits for.
   */
  get busy(): boolean {
    return this.currentTurnId !== null || this.answering || this.owes;
  }

  /**
   * The half of `busy` that outlives the turn it started in: an approval or a
   * question nobody has answered, and a background task.
   *
   * It exists for the one caller that runs *inside* the result handler — the
   * CLI clears `currentTurnId` after the sink has been told, so `busy` there
   * still counts the turn that has just ended, and a caller asking "is there
   * anything left" would always hear yes.
   */
  get owes(): boolean {
    return this.pending.size > 0 || this.backgrounded.size > 0;
  }

  start() {
    const opts: Options = {
      cwd: this.params.cwd,
      // Always asked for, even when the thread does not want incremental text.
      // The SDK takes this at start time only — `Query` has no control request
      // for it — so a thread that could not ask for it here could never turn
      // streaming on without a restart. The gate is `params.streaming`, which
      // `setStreaming` moves at any time, and which the `stream_event` case
      // reads. The extra messages cross a pipe to a subprocess on this machine;
      // nothing goes on the wire to a client until an item changes.
      includePartialMessages: true,
      permissionMode: toSdkMode(this.params.permissionMode),
      // Consent flag, not an override: the SDK requires it to be true *before*
      // `bypassPermissions` can be selected, and it is a start-time-only option.
      // Setting it from the initial mode would mean a live session started in
      // `default` could never be switched to bypass. Actual behaviour is
      // governed entirely by `permissionMode`, which we can change at runtime.
      allowDangerouslySkipPermissions: true,
      abortController: this.abort,
      sessionStore: this.params.sessionStore,
      sessionStoreFlush: "eager",
      canUseTool: (name, input, o) => this.canUseTool(name, input, o),
      settingSources: ["user", "project", "local"],
      // Claude Code's own prompt, with covey's note after it. The SDK records
      // the rendered prompt on the conversation's first request and sends the
      // record on every later request and resume, so a thread already running
      // keeps the note it started with until it compacts; a new thread takes
      // the new text at once. That is the behaviour to want — a prompt that
      // changed mid-conversation would invalidate the cached prefix and throw
      // away the model's earlier reasoning — so the recording stays on.
      systemPrompt: {
        type: "preset" as const,
        preset: "claude_code" as const,
        ...(this.params.systemPromptAppend ? { append: this.params.systemPromptAppend } : {}),
      },
      // What the agent inside this session is allowed to know about itself.
      // Nothing else on the wire can tell it: the daemon sees a websocket, not
      // the process behind it, so an agent that creates a thread can only say
      // "I am a child of this thread" if it was told which thread it is.
      // The SDK *replaces* the environment with this object rather than
      // merging it, so `process.env` is spread first — dropping it would take
      // PATH, HOME and the credentials with it.
      // The thread's secrets go in before covey's own names, which no secret
      // may take, so the two can never disagree about what this thread is.
      env: {
        ...withoutAdminKey(process.env),
        ...this.params.secrets,
        COVEY_THREAD_ID: this.params.threadId,
        COVEY_PROJECT_ID: this.params.projectId,
        ...sharedEnv(this.params.sharedFolders ?? []),
        ...(this.params.adminKey ? { [ADMIN_KEY_ENV]: this.params.adminKey } : {}),
      },
      // The covey chat runs covey's own read-only commands with no approval
      // (#320). The key is what makes a session the chat, so the rules go
      // with it and with nothing else.
      ...(this.params.adminKey ? { allowedTools: [...CHAT_READ_RULES] } : {}),
      ...(this.params.model ? { model: this.params.model } : {}),
      // The settings key and not the option `additionalDirectories`. The
      // option loads the skills, commands and agents under `.claude/` of each
      // directory, so any thread could give a skill to every other session.
      // The settings key gives access to the files and loads nothing.
      ...(this.params.sharedFolders?.length ? { settings: { permissions: { additionalDirectories: this.params.sharedFolders.map((f) => f.path) } } } : {}),
      ...(this.params.additionalDirectories ? { additionalDirectories: this.params.additionalDirectories } : {}),
      ...(this.params.plugins?.length ? { plugins: this.params.plugins.map((path) => ({ type: "local" as const, path })) } : {}),
      ...(this.params.resume ? { resume: this.params.sessionId } : { sessionId: this.params.sessionId }),
      stderr: (d) => {
        if (process.env.COVEY_DEBUG) process.stderr.write(`[claude ${this.params.threadId.slice(0, 8)}] ${d}`);
      },
    };
    this.sink.onStatus("starting");
    this.q = this.spawn({ prompt: this.input(), options: opts });
    void this.pump();
  }

  private async *input(): AsyncIterable<SDKUserMessage> {
    while (!this.closed) {
      if (this.queue.length === 0) {
        await new Promise<void>((r) => (this.wake = r));
        this.wake = null;
        continue;
      }
      yield this.queue.shift()!;
    }
  }

  sendTurn(turnId: string, text: string, attachments: Attachment[] = []) {
    this.currentTurnId = turnId;
    this.turnStartedAt = Date.now();
    this.interrupted = false;
    this.enqueue(text, attachments);
    this.sink.onStatus("running");
    this.wake?.();
  }

  /**
   * Add a message to the turn already in flight rather than to a new one.
   *
   * The CLI takes queued user messages off its input stream between tool
   * rounds and folds them into the running turn, so a message typed while the
   * agent works reaches it at the next boundary instead of waiting for the
   * whole turn to end. There is nothing to do here but push it and leave the
   * turn's own bookkeeping — `currentTurnId`, the start time — alone: the
   * result the turn eventually reports covers both messages.
   */
  foldIntoTurn(text: string, attachments: Attachment[] = []) {
    this.enqueue(text, attachments);
    this.wake?.();
  }

  private enqueue(text: string, attachments: Attachment[]) {
    // Images go in as real image blocks (and first — the API prefers images
    // ahead of the text that refers to them); everything else is referenced by
    // path so the agent can open it itself.
    const { blocks, noteLines } = attachmentBlocks(attachments, this.params.cwd);
    const parts: any[] = [...blocks];
    const body = noteLines.length ? `${text}\n\n${noteLines.join("\n")}` : text;
    parts.push({ type: "text", text: body });
    this.queue.push({
      type: "user",
      message: { role: "user", content: parts },
      parent_tool_use_id: null,
      session_id: this.params.sessionId,
      origin: { kind: "human" },
    } as SDKUserMessage);
  }

  /**
   * Hand in-flight tool calls off to the background — what ctrl+b does in the
   * CLI. Each blocking call answers straight away with "running in the
   * background" so the turn moves on, and the work reports back later through
   * `task_notification`.
   *
   * @returns false only when `toolUseId` named nothing that was running.
   * @throws when the session has no live query, or the CLI has background
   *   tasks switched off.
   */
  async backgroundTasks(toolUseId?: string): Promise<boolean> {
    if (!this.q) throw new Error("no live session");
    return (await this.q.backgroundTasks(toolUseId)) !== false;
  }

  async interrupt() {
    try {
      await this.q?.interrupt();
    } catch {
      /* ignore */
    }
    this.failPending("interrupted");
    // The turn is over even if the CLI has not reported its result yet. Without
    // this the session would count as busy for ever after an interrupt, and the
    // idle sweep would never release it.
    this.currentTurnId = null;
    this.answering = false;
    this.interrupted = true;
    this.sink.onStatus("interrupted");
  }

  async setPermissionMode(mode: PermissionMode) {
    this.params.permissionMode = mode;
    this.params.permissionModeExplicit = true;
    await this.q?.setPermissionMode(toSdkMode(mode)).catch(() => {});
  }
  async setModel(model: string | null) {
    this.params.model = model;
    await this.q?.setModel(model ?? undefined).catch(() => {});
  }

  /**
   * Turn incremental text on or off, live. Mid-turn is safe in both
   * directions:
   *
   *  - On: the blocks already open have no entry in `blocks`, so their deltas
   *    are dropped until the next block starts. The `assistant` message at the
   *    end of the message still writes every block whole.
   *  - Off: the blocks already open are finished here, so no row is left with
   *    a cursor on it that never moves. The `assistant` message then writes
   *    those same rows whole, because the id of a row comes from the block's
   *    place in the message and not from which path wrote it.
   */
  setStreaming(streaming: boolean) {
    if (this.params.streaming === streaming) return;
    this.params.streaming = streaming;
    if (streaming) return;
    const now = this.sink.now();
    const base = { threadId: this.params.threadId, turnId: this.currentTurnId, seq: 0, createdAt: now, updatedAt: now };
    for (const b of this.blocks) {
      if (!b || b.done) continue;
      if (b.kind === "text") this.sink.upsertItem({ ...base, id: b.itemId, kind: "assistant", text: b.text, streaming: false, model: this.params.model });
      else if (b.kind === "thinking") this.sink.upsertItem({ ...base, id: b.itemId, kind: "thinking", text: b.text, streaming: false });
    }
  }

  stop() {
    this.closed = true;
    this.failPending("stopped");
    this.abort.abort();
    this.wake?.();
    this.q = null;
  }

  respond(requestId: string, result: PermissionResult): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    p.resolve(result);
    return true;
  }

  answer(requestId: string, answer: ApprovalAnswer): boolean {
    const { behavior, ...extra } = answer;
    const result = this.buildResponse(requestId, behavior, extra);
    return result !== null && this.respond(requestId, result);
  }

  private failPending(reason: string) {
    for (const [id, p] of this.pending) {
      p.resolve({ behavior: "deny", message: reason });
      this.pending.delete(id);
    }
  }

  // ------------------------------------------------------------------------

  private async canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    o: { signal: AbortSignal; suggestions?: unknown[]; toolUseID: string; description?: string; decisionReason?: string },
  ): Promise<PermissionResult> {
    const requestId = randomUUID();
    const now = this.sink.now();
    const base = { id: `req:${requestId}`, threadId: this.params.threadId, turnId: this.currentTurnId, seq: 0, createdAt: now, updatedAt: now };
    let item: ApprovalItem | QuestionItem;
    if (toolName === "AskUserQuestion") {
      item = {
        ...base,
        kind: "question",
        requestId,
        questions: asksOf(input),
        answers: [],
        status: "pending",
      };
    } else {
      item = {
        ...base,
        kind: "approval",
        requestId,
        toolUseId: o.toolUseID,
        toolName,
        input,
        summary: o.description ?? summariseTool(toolName, input),
        suggestions: o.suggestions ?? [],
        status: "pending",
        decidedAt: null,
      };
    }
    this.sink.upsertItem(item);
    this.sink.onStatus("waiting");
    const result = await new Promise<PermissionResult>((resolve) => {
      this.pending.set(requestId, { resolve, item, input });
      o.signal.addEventListener("abort", () => {
        if (this.pending.delete(requestId)) {
          this.sink.upsertItem({ ...item, status: "expired", updatedAt: this.sink.now() } as TimelineItem);
          resolve({ behavior: "deny", message: "aborted" });
        }
      });
    });
    const decidedAt = this.sink.now();
    if (item.kind === "question") {
      // Read the answers back off the map that went to the CLI, so the
      // transcript shows exactly what the agent was told.
      const given = result.behavior === "allow" ? ((result.updatedInput as any)?.answers as Record<string, string> | undefined) ?? {} : {};
      const answers = item.questions.map((q) => given[q.question] ?? "");
      this.sink.upsertItem({ ...item, status: result.behavior === "allow" ? "answered" : "expired", answers, updatedAt: decidedAt });
    } else {
      this.sink.upsertItem({ ...item, status: result.behavior === "allow" ? "allowed" : "denied", decidedAt, updatedAt: decidedAt });
    }
    if (this.q) this.sink.onStatus("running");
    return result;
  }

  /** Build the PermissionResult for an approval/question response. */
  buildResponse(requestId: string, behavior: "allow" | "deny", extra: { updatedPermissions?: unknown[]; message?: string; answer?: string; answers?: string[] }): PermissionResult | null {
    const p = this.pending.get(requestId);
    if (!p) return null;
    if (behavior === "deny") return { behavior: "deny", message: extra.message ?? "User denied", interrupt: false };
    if (p.item.kind === "question") {
      // `updatedInput` is validated against AskUserQuestionInput, which requires
      // at least one question — so the original input has to be passed through
      // rather than rebuilt.
      const questions = Array.isArray(p.input.questions) ? (p.input.questions as any[]) : [];
      // The question text is the key the CLI reads the answer by. It drops any
      // question it finds no key for, and never tells the agent it did, so
      // every question the user answered needs an entry here.
      const given = extra.answers ?? (extra.answer !== undefined ? [extra.answer] : []);
      const answers: Record<string, string> = {};
      questions.forEach((q: any, i: number) => {
        if (q?.question && given[i]) answers[q.question] = given[i]!;
      });
      // A freeform answer is reported separately from a structured choice, but
      // only for a lone question: the CLI prefers `response` over the whole
      // answers map, so on a multi-question ask it would hide every choice.
      const lone = questions.length === 1 ? given[0] : undefined;
      const chosen = (questions[0]?.options ?? []).some((op: any) => op?.label === lone);
      return {
        behavior: "allow",
        updatedInput: { ...p.input, answers, ...(lone && !chosen ? { response: lone } : {}) },
      };
    }
    return { behavior: "allow", updatedPermissions: (extra.updatedPermissions as any) ?? undefined };
  }

  pendingItem(requestId: string): ApprovalItem | QuestionItem | null {
    return this.pending.get(requestId)?.item ?? null;
  }

  /**
   * Read the `/` menu off the live query. A session that is starting, or one
   * that ended between the init message and this call, has nothing to say:
   * the thread keeps its last known list rather than losing it to an error.
   */
  private async readCommands(): Promise<void> {
    try {
      const commands = await this.q?.supportedCommands();
      if (commands) this.sink.onCommands(toCommandInfos(commands, this.terminalCommands));
    } catch {
      /* the list stays as it was */
    }
  }

  // ------------------------------------------------------------------------

  private async pump() {
    try {
      for await (const msg of this.q!) {
        if (this.closed) break;
        this.handle(msg);
      }
      if (!this.closed) this.sink.onStatus("idle");
    } catch (e: any) {
      if (this.closed || this.abort.signal.aborted) return;
      this.sink.onStatus("error", e?.message ?? String(e));
      const now = this.sink.now();
      this.sink.upsertItem({ id: `err:${randomUUID()}`, threadId: this.params.threadId, turnId: this.currentTurnId, seq: 0, createdAt: now, updatedAt: now, kind: "error", text: withLoginHint(e?.message ?? String(e)) });
    } finally {
      this.q = null;
      this.closed = true;
      // The query is over, so nothing more is coming. A session left
      // `answering` here would be busy for ever and never released.
      this.answering = false;
    }
  }

  private newItemId() {
    return `${this.params.threadId.slice(0, 8)}:${randomUUID()}`;
  }

  /**
   * The item id for one block of one API message.
   *
   * The CLI sends a separate `assistant` message for every content block, and
   * each one holds a single-entry `content` array, so the index inside that
   * array is always 0 and identifies nothing. What identifies a block is its
   * place in the message: the stream event calls that `index`, and the
   * `assistant` messages arrive in the same order, so counting them gives the
   * same number. Both paths therefore name one row rather than two, a block
   * cannot land on the row of the block before it, and a replay of the message
   * names the same rows again.
   */
  private blockItemId(messageId: string | null, ordinal: number): string {
    return messageId ? `${messageId}:${ordinal}` : this.newItemId();
  }

  /** The place of the next block of `messageId`, counted across the several
   *  `assistant` messages that share that id. */
  private nextOrdinal(messageId: string | null): number {
    if (!messageId) return 0;
    if (this.ordinals.messageId !== messageId) this.ordinals = { messageId, n: 0 };
    return this.ordinals.n++;
  }

  /**
   * Open a turn for work covey never asked for.
   *
   * The CLI starts work covey never asked for, as it ends turns covey never
   * started. A background task completes, the CLI hands the notification to
   * the agent, and the agent reads files, runs commands and writes prose —
   * with no turn in flight, because `currentTurnId` went to null at the
   * earlier result. Measured on 2026-09-25: 52 items over 34 minutes, every
   * one of them filed under no turn, while the thread read idle and the
   * `turns` table held no row for any of it (#156).
   *
   * So the output itself opens a turn, which the next result ends like any
   * other. `answering` is then no longer the only thing holding the session:
   * the thread says running, `sessionBusy` sees it, and `onTurnComplete`
   * accounts for the work.
   */
  private openUnpromptedTurn() {
    const turnId = this.sink.onUnpromptedTurn();
    if (!turnId) return;
    this.currentTurnId = turnId;
    this.turnStartedAt = Date.now();
  }

  /** A task has left the foreground: remember it, and say so on its row. */
  private goneToBackground(taskId: string) {
    this.backgrounded.add(taskId);
    this.markBackground(taskId, { state: "running", summary: null });
  }

  /**
   * Record a background task's state on the tool row that started it.
   * Returns false when the task has no row here, so the caller can fall back
   * to a plain note.
   */
  private markBackground(taskId: string, bg: Omit<ToolBackground, "taskId">): boolean {
    const toolUseId = this.taskTools.get(taskId);
    if (!toolUseId) return false;
    const item = this.sink.getItemByToolUse(toolUseId);
    if (!item) return false;
    const now = this.sink.now();
    this.sink.upsertItem({
      ...item,
      // The turn stopped waiting on this call, so the row is no longer
      // "running" — `background.state` is what tracks the work itself.
      status: bg.state === "failed" ? "error" : item.status === "running" ? "completed" : item.status,
      isError: bg.state === "failed" ? true : item.isError,
      background: { taskId, state: bg.state, summary: bg.summary, ...(bg.outputFile ? { outputFile: bg.outputFile } : {}) },
      updatedAt: now,
    });
    return true;
  }

  private handle(msg: SDKMessage) {
    const writing = isWork(msg);
    if (writing) {
      this.answering = true;
      // Ahead of `base`, so this message's own items carry the new turn.
      if (this.currentTurnId === null && !this.interrupted) this.openUnpromptedTurn();
    }
    const now = this.sink.now();
    const base = { threadId: this.params.threadId, turnId: this.currentTurnId, seq: 0, createdAt: now, updatedAt: now };
    switch (msg.type) {
      case "system": {
        if (msg.subtype === "init") {
          this.sink.onSessionInit({ model: msg.model, version: msg.claude_code_version, permissionMode: msg.permissionMode });
          this.terminalCommands = msg.terminal_slash_commands ?? [];
          // The init message names the commands but not their descriptions, so
          // the menu still needs the full list. Ask for it here, where the
          // session is known to be up, and let the answer arrive late.
          void this.readCommands();
        } else if (msg.subtype === "commands_changed") {
          // The SDK found more skills. It replaces its list rather than
          // patching it, so we replace ours.
          this.sink.onCommands(toCommandInfos(msg.commands, this.terminalCommands));
        } else if (msg.subtype === "local_command_output") {
          // A command the CLI answered itself, such as /usage. Without this the
          // user runs the command and sees nothing at all.
          this.sink.upsertItem({ ...base, id: this.newItemId(), kind: "assistant", text: msg.content, streaming: false, model: null });
        } else if (msg.subtype === "compact_boundary") {
          this.sink.upsertItem({ ...base, id: this.newItemId(), kind: "note", tone: "info", text: `Context compacted (${msg.compact_metadata.trigger})` });
        } else if (msg.subtype === "task_started") {
          // The one message carrying both ids; later ones name the task only.
          if (msg.tool_use_id) this.taskTools.set(msg.task_id, msg.tool_use_id);
          // Tools the *model* chose to run in the background (Bash with
          // run_in_background, async subagents) start out there.
          if (msg.is_backgrounded) this.goneToBackground(msg.task_id);
        } else if (msg.subtype === "task_updated") {
          // A foreground call moving to the background — what ctrl+b does.
          if (msg.patch.is_backgrounded) this.goneToBackground(msg.task_id);
        } else if (msg.subtype === "task_notification") {
          if (msg.tool_use_id) this.taskTools.set(msg.task_id, msg.tool_use_id);
          // Every task reports here, foreground ones included; those already
          // answered through their own tool_result and have nothing to add.
          const wasBackgrounded = this.backgrounded.delete(msg.task_id);
          const settled = wasBackgrounded && this.markBackground(msg.task_id, {
            state: msg.status === "completed" ? "completed" : msg.status === "failed" ? "failed" : "stopped",
            summary: msg.summary || null,
            outputFile: msg.output_file || null,
          });
          // The task is over either way, so the id mapping goes with it.
          this.taskTools.delete(msg.task_id);
          // A backgrounded task whose tool call we never saw (started before a
          // reconnect, say) still deserves a line rather than silence — but
          // only if it is real work, not housekeeping.
          if (wasBackgrounded && !settled && !msg.ambient && !msg.skip_transcript) {
            this.sink.upsertItem({ ...base, id: this.newItemId(), kind: "note", tone: msg.status === "failed" ? "warning" : "info", text: `Background task ${msg.status}: ${msg.summary}` });
          }
        }
        return;
      }
      case "stream_event": {
        if (msg.parent_tool_use_id) return; // subagent internals: skip
        const ev = msg.event as any;
        // Empty the block table on every message, whether the thread streams
        // or not. A turn interrupted part way through a message leaves entries
        // behind, and the `assistant` case reads a leftover entry as "this
        // block streamed" and writes the next message over the older item.
        if (ev.type === "message_start") {
          this.blocks = [];
          this.streamMessageId = (ev.message?.id as string | undefined) ?? null;
          return;
        }
        // The thread does not want incremental text. Dropping the rest of the
        // case leaves `blocks` empty, which is the state the `assistant` case
        // below reads as "nothing streamed": it then derives the item ids from
        // the API message id and writes each block once, whole.
        if (!this.params.streaming) return;
        switch (ev.type) {
          case "content_block_start": {
            const cb = ev.content_block;
            const itemId = this.blockItemId(this.streamMessageId, ev.index);
            if (cb.type === "text") {
              this.blocks[ev.index] = { itemId, kind: "text", text: cb.text ?? "", json: "" };
              this.sink.upsertItem({ ...base, id: itemId, kind: "assistant", text: cb.text ?? "", streaming: true, model: this.params.model }, { streaming: true });
            } else if (cb.type === "thinking") {
              this.blocks[ev.index] = { itemId, kind: "thinking", text: cb.thinking ?? "", json: "" };
              this.sink.upsertItem({ ...base, id: itemId, kind: "thinking", text: "", streaming: true }, { streaming: true });
            } else if (cb.type === "tool_use") {
              this.blocks[ev.index] = { itemId, kind: "tool", text: "", json: "", toolName: cb.name, toolUseId: cb.id };
              this.sink.upsertItem({ ...base, id: itemId, kind: "tool", toolUseId: cb.id, toolName: cb.name, input: {}, summary: summariseTool(cb.name, {}), status: "running", output: null, isError: false, parentToolUseId: null, durationMs: null }, { streaming: true });
            }
            return;
          }
          case "content_block_delta": {
            const b = this.blocks[ev.index];
            if (!b) return;
            const d = ev.delta;
            if (d.type === "text_delta" && b.kind === "text") {
              b.text += d.text;
              this.sink.upsertItem({ ...base, id: b.itemId, kind: "assistant", text: b.text, streaming: true, model: this.params.model }, { streaming: true });
            } else if (d.type === "thinking_delta" && b.kind === "thinking") {
              b.text += d.thinking;
              this.sink.upsertItem({ ...base, id: b.itemId, kind: "thinking", text: b.text, streaming: true }, { streaming: true });
            } else if (d.type === "input_json_delta" && b.kind === "tool") {
              b.json += d.partial_json;
            }
            return;
          }
          case "content_block_stop": {
            const b = this.blocks[ev.index];
            // The `assistant` message for this block arrives before its stop
            // event and carries the text in full. Writing the accumulated text
            // over it would undo that, so the reconciled block is left alone.
            if (!b || b.done) return;
            if (b.kind === "text") {
              this.sink.upsertItem({ ...base, id: b.itemId, kind: "assistant", text: b.text, streaming: false, model: this.params.model });
            } else if (b.kind === "thinking") {
              this.sink.upsertItem({ ...base, id: b.itemId, kind: "thinking", text: b.text, streaming: false });
            } else if (b.kind === "tool") {
              let input: unknown = {};
              try { input = b.json ? JSON.parse(b.json) : {}; } catch { input = { _raw: b.json }; }
              this.sink.upsertItem({ ...base, id: b.itemId, kind: "tool", toolUseId: b.toolUseId!, toolName: b.toolName!, input, summary: summariseTool(b.toolName!, input), status: "running", output: null, isError: false, parentToolUseId: null, durationMs: null });
            }
            return;
          }
          default:
            return;
        }
      }
      case "assistant": {
        if (msg.parent_tool_use_id) return;
        // Authoritative reconciliation of the streamed blocks (covers the case
        // where partial events were dropped, e.g. on resume replay).
        const content = (msg.message.content ?? []) as any[];
        const messageId = (msg.message.id as string | undefined) ?? null;
        for (const cb of content) {
          // Every block takes the next place in the message, whatever its
          // type, so this number keeps step with the stream's block indices.
          const ordinal = this.nextOrdinal(messageId);
          const blockId = this.blockItemId(messageId, ordinal);
          const b = this.blocks[ordinal];
          if (b) b.done = true;
          if (cb.type === "text") {
            this.lastProse = { id: blockId, text: String(cb.text ?? ""), turnId: this.currentTurnId };
            this.sink.upsertItem({ ...base, id: blockId, kind: "assistant", text: cb.text, streaming: false, model: msg.message.model ?? this.params.model });
          } else if (cb.type === "thinking") {
            this.sink.upsertItem({ ...base, id: blockId, kind: "thinking", text: cb.thinking ?? "", streaming: false });
          } else if (cb.type === "tool_use") {
            const existing = this.sink.getItemByToolUse(cb.id);
            const id = existing?.id ?? blockId;
            this.sink.upsertItem({ ...base, ...(existing ?? {}), id, kind: "tool", toolUseId: cb.id, toolName: cb.name, input: cb.input, summary: summariseTool(cb.name, cb.input), status: existing?.status ?? "running", output: existing?.output ?? null, isError: existing?.isError ?? false, parentToolUseId: null, durationMs: existing?.durationMs ?? null, updatedAt: now });
          }
        }
        if (msg.message.model) this.sink.onModelUsed(msg.message.model);
        return;
      }
      case "user": {
        // tool results come back as user messages
        const content = msg.message.content;
        if (!Array.isArray(content)) return;
        for (const cb of content as any[]) {
          if (cb.type !== "tool_result") continue;
          const item = this.sink.getItemByToolUse(cb.tool_use_id);
          if (!item) continue;
          const text = Array.isArray(cb.content)
            ? cb.content.map((c: any) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n")
            : String(cb.content ?? "");
          this.sink.upsertItem({ ...item, status: cb.is_error ? "error" : item.status === "denied" ? "denied" : "completed", output: text.length > 20_000 ? text.slice(0, 20_000) + "\n…(truncated)" : text, isError: !!cb.is_error, durationMs: Date.now() - Date.parse(item.createdAt), updatedAt: now });
        }
        return;
      }
      case "result": {
        const r: any = msg;
        const usage = this.turnUsage(r.modelUsage);
        this.sink.onTurnComplete({
          usage,
          isError: !!r.is_error,
          result: r.result ?? "",
          userMessageUuid: r.user_message_uuid ?? r.user_message_uuids?.[0] ?? null,
        });
        if (r.is_error && r.result) this.resultError(base, String(r.result));
        this.lastProse = null;
        this.currentTurnId = null;
        this.answering = false;
        this.interrupted = false;
        return;
      }
      default:
        return;
    }
  }

  /**
   * The error a turn ended with. Claude Code writes a refusal twice: as the
   * turn's text and again as the error result. The error takes the place of
   * that text, so the reader reads it once, in the colour of a failure (#318).
   */
  private resultError(base: { threadId: string; turnId: string | null; seq: number; createdAt: string; updatedAt: string }, text: string) {
    const prose = this.lastProse;
    const echo = prose && prose.turnId === this.currentTurnId && prose.text.trim() === text.trim() ? prose.id : null;
    this.sink.upsertItem({ ...base, id: echo ?? this.newItemId(), kind: "error", text: withLoginHint(text) });
  }

  /** This turn's share of the session's running totals. */
  private turnUsage(modelUsage: unknown): TurnUsage {
    const now = (modelUsage ?? {}) as Record<string, ModelUsageLike>;
    const usage = turnUsageDelta(this.usageBase, now);
    // Copy, not keep: the SDK may hand back the same object each time.
    this.usageBase = Object.fromEntries(Object.entries(now).map(([m, u]) => [m, { ...u }]));
    return usage;
  }
}

/** The fields of the SDK's `ModelUsage` that a total needs. */
export interface ModelUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  costUSD?: number;
}

/**
 * What one turn spent, from two readings of the session's running totals.
 *
 * `modelUsage` covers the main loop, subagents and sidechains, which `usage`
 * does not, so it is the figure to account from. It is cumulative for the
 * whole session, so the turn's own spend is the difference from the last
 * result. A counter that went down means the session reset its totals (a
 * resume, or a `/clear`), and the new value is then the whole delta.
 *
 * Tokens spent by a turn that reported no result — an interrupt, say — are not
 * lost: they stay in the running total and land on the next turn that reports.
 */
export function turnUsageDelta(
  before: Record<string, ModelUsageLike>,
  after: Record<string, ModelUsageLike>,
): TurnUsage {
  const byModel: ModelCounts[] = [];
  const total: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0, byModel };
  const sub = (a: number | undefined, b: number | undefined) => {
    const now = a ?? 0;
    const was = b ?? 0;
    return now < was ? now : now - was;
  };
  for (const [model, u] of Object.entries(after)) {
    const was = before[model];
    const row: ModelCounts = {
      model,
      inputTokens: sub(u?.inputTokens, was?.inputTokens),
      outputTokens: sub(u?.outputTokens, was?.outputTokens),
      cacheCreationInputTokens: sub(u?.cacheCreationInputTokens, was?.cacheCreationInputTokens),
      cacheReadInputTokens: sub(u?.cacheReadInputTokens, was?.cacheReadInputTokens),
      estimatedCostUsd: sub(u?.costUSD, was?.costUSD),
    };
    // A model the turn did not touch keeps its totals from the turn before it.
    if (row.inputTokens === 0 && row.outputTokens === 0 && row.cacheCreationInputTokens === 0
      && row.cacheReadInputTokens === 0 && row.estimatedCostUsd === 0) continue;
    byModel.push(row);
    total.inputTokens += row.inputTokens;
    total.outputTokens += row.outputTokens;
    total.cacheCreationInputTokens += row.cacheCreationInputTokens;
    total.cacheReadInputTokens += row.cacheReadInputTokens;
    total.estimatedCostUsd += row.estimatedCostUsd;
  }
  // The model that did most of the work comes first; the engine labels the
  // turn's row with it.
  byModel.sort((a, b) => b.outputTokens - a.outputTokens);
  return total;
}

/**
 * Read the questions out of an `AskUserQuestion` input. The tool accepts one to
 * four, and a question with no choices takes free text.
 */
function asksOf(input: Record<string, unknown>): QuestionAsk[] {
  const qs = Array.isArray(input.questions) ? (input.questions as any[]) : [];
  return qs.map((q: any) => ({
    question: String(q?.question ?? ""),
    ...(q?.header ? { header: String(q.header) } : {}),
    options: Array.isArray(q?.options) && q.options.length > 0
      ? q.options.map((op: any) => ({ label: String(op?.label ?? ""), ...(op?.description ? { description: String(op.description) } : {}) }))
      : null,
  }));
}

function toSdkMode(m: PermissionMode): SdkPermissionMode {
  return m as SdkPermissionMode;
}

/**
 * True when a message from the CLI is the CLI at work: this process is in the
 * middle of something, and output with no turn open opens one (#156).
 */
function isWork(msg: SDKMessage): boolean {
  // Model output, a tool result and a command the CLI answered itself all
  // mean the same thing here: this process is in the middle of something.
  // A `result` in `handle` is the only message that takes it back.
  //
  // A replay is not work (#324). The CLI repeats input it took as a `user`
  // message with `isReplay`, and the model change covey sends with
  // `setModel` comes back that way: `<local-command-stdout>Set model to …`,
  // with no result after it. Read as work, it opened a turn that stayed
  // running, and the reader's next message was folded into it.
  const replay = msg.type === "user" && (msg as { isReplay?: boolean }).isReplay === true;
  return msg.type === "assistant" || msg.type === "stream_event" || (msg.type === "user" && !replay)
    || (msg.type === "system" && msg.subtype === "local_command_output");
}
