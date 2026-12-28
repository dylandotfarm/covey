import type { ApprovalItem, Attachment, ModelChoice, PermissionMode, QuestionItem, SharedFolder, SlashCommandInfo, TimelineItem, ToolCallItem, TurnUsage } from "@covey/protocol";

/**
 * The seam between the engine and the agent that does the work (#246).
 *
 * The engine starts one `AgentSession` for each live thread and talks to it
 * through this interface alone. The session talks back through a
 * `SessionSink`. Claude Code is one backend (`claudeBackend.ts`); every agent
 * that speaks the Agent Client Protocol is the other (`acpBackend.ts`, #250).
 * Each states what it can do in `AgentCapabilities`, and a thread picks its
 * backend with `Thread.provider` and `Thread.agent`.
 *
 * Nothing in this file may name a type of one agent's SDK.
 */
export interface AgentSession {
  /** True from `start` until `stop`, while the process can take a turn. */
  readonly running: boolean;
  /** The turn the session works on now, or `null` between turns. */
  readonly activeTurnId: string | null;
  /**
   * True while the session owes somebody an answer: a turn in flight, an
   * approval or a question nobody has answered, or a background task. The
   * engine never releases a busy session for idleness.
   */
  readonly busy: boolean;
  /**
   * The half of `busy` that outlives the turn it started in: an approval or a
   * question nobody has answered, and a background task. The engine reads it
   * inside the turn's own result handler, where `busy` still counts the turn
   * that has just ended.
   */
  readonly owes: boolean;
  /**
   * The pid of the agent's own process, when the backend starts one itself.
   * An archive stops what the thread left running, and leaves this one to
   * `stop`. The Claude backend leaves it out: its process carries no mark of
   * a tool call, so the list never holds it.
   */
  readonly pid?: number | null;

  /** Start the process. The sink hears `starting` at once. */
  start(): void;
  /** Start a new turn with this message. */
  sendTurn(turnId: string, text: string, attachments?: Attachment[]): void;
  /** Add a message to the turn in flight, rather than start a new turn. */
  foldIntoTurn(text: string, attachments?: Attachment[]): void;
  /** Stop the turn in flight. The session stays live for the next turn. */
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  /** `null` is the agent's own default model. */
  setModel(model: string | null): Promise<void>;
  /** Forward incremental text, or stop. Changeable while a turn runs. */
  setStreaming(streaming: boolean): void;
  /**
   * Send the tool calls in flight to the background. Only a backend with
   * `capabilities.backgroundTasks` is asked.
   *
   * @returns false when `toolUseId` named nothing that was running.
   */
  backgroundTasks(toolUseId?: string): Promise<boolean>;
  /** Stop the process for good. Every approval it holds is denied. */
  stop(): void;
  /** The approval or the question that waits under this id, or `null`. */
  pendingItem(requestId: string): ApprovalItem | QuestionItem | null;
  /**
   * Answer an approval or a question.
   *
   * @returns false when nothing waits under this id.
   */
  answer(requestId: string, answer: ApprovalAnswer): boolean;
}

/** What a person said to an approval or a question. */
export interface ApprovalAnswer {
  behavior: "allow" | "deny";
  updatedPermissions?: unknown[];
  message?: string;
  /** The answer to a lone question. */
  answer?: string;
  /** One answer for each question, in order. */
  answers?: string[];
}

/**
 * How a session reports to the engine. Every timeline item, every status and
 * the end of every turn comes through here.
 */
export interface SessionSink {
  upsertItem(item: TimelineItem, opts?: { streaming?: boolean }): void;
  getItemByToolUse(toolUseId: string): ToolCallItem | null;
  onStatus(status: "starting" | "running" | "waiting" | "idle" | "error" | "interrupted", error?: string): void;
  onTurnComplete(info: { usage: TurnUsage; isError: boolean; result: string; userMessageUuid: string | null }): void;
  /**
   * The agent writes and the engine holds no turn: a background task reported
   * and woke the agent (#156). Open a turn for the work and answer with its
   * id, or `null` when there is no thread to open one on.
   */
  onUnpromptedTurn(): string | null;
  /** The session started. `version` is the version of the agent itself. */
  onSessionInit(info: { model: string; version: string; permissionMode: string }): void;
  onModelUsed(model: string): void;
  /** The whole `/` menu for this thread, replacing whatever it held before. */
  onCommands(commands: SlashCommandInfo[]): void;
  now(): string;
}

/** What the engine tells a backend about the session to start. */
export interface AgentSessionParams {
  threadId: string;
  sessionId: string;
  cwd: string;
  model: string | null;
  permissionMode: PermissionMode;
  /** True once the user picked a mode for this thread, rather than inheriting
   *  the default resolved from their settings. */
  permissionModeExplicit: boolean;
  /** True when a transcript for this session already exists. The engine sets
   *  it only for a backend with `capabilities.resume`. */
  resume: boolean;
  /** Forward incremental text for this thread. Changeable while it runs. */
  streaming: boolean;
  /** The project the thread works in, for the session's environment. */
  projectId: string;
  /** The thread's secrets (#126), for the session's environment. */
  secrets?: Record<string, string>;
  /** The shared folders of the thread (`sharedFiles.ts`). Every backend puts their paths in the environment. */
  sharedFolders?: SharedFolder[];
  /** The daemon's admin key, for the covey chat's session alone (#247). */
  adminKey?: string;
  /** Plugin directories. The engine sets them only for a backend with
   *  `capabilities.plugins`, and always with `systemPromptAppend`. */
  plugins?: string[];
  /**
   * Text after the agent's own system prompt: covey's preamble. Every backend
   * gets it when covey has a plugin to point at. A backend with no
   * `capabilities.plugins` gets a version that names the skill's file in
   * place of the skill (`preambleWithoutPlugin`), and delivers it however its
   * agent can: the ACP backend uses the agent's system prompt when the agent
   * offers one, and the first message of a new session when it does not.
   */
  systemPromptAppend?: string;
  /**
   * Take secrets out of what the session writes to its transcript. The engine
   * hands in the thread's own redactor, so a resumed session never reads a
   * secret back (#126).
   */
  redact<T>(value: T): T;
}

/**
 * What a backend can do. The engine reads these flags and takes the simpler
 * path when one is false, the way a client reads `MachineCapabilities`.
 */
export interface AgentCapabilities {
  /** A released session comes back from its transcript, so the next turn
   *  resumes rather than starts again. */
  resume: boolean;
  /** A turn's result carries token counts and a cost. */
  usage: boolean;
  /** The session takes a plugin directory, so covey can give it the
   *  `/covey` skill by name. Without it, the preamble names the skill's file. */
  plugins: boolean;
  /** The agent can say which models it offers, and reports its own version
   *  when a session starts, so an update reads the list again. The
   *  project's and the machine's model defaults are models of this agent, so
   *  a backend without it runs only the thread's own model choice. */
  models: boolean;
  /** The agent can send a tool call to the background, and a background task
   *  holds the session until it reports. */
  backgroundTasks: boolean;
  /** The sessions share a credential store whose token covey watches and
   *  makes the agent refresh, and a failure on that token is recognised and
   *  recovered from (`auth.ts`). */
  credentials: boolean;
  /** A refusal on the plan's usage limit is recognised, and the turn is sent
   *  again when the limit resets (`usageLimit.ts`). */
  usageLimit: boolean;
}

/** The models an agent offers, read from the agent itself. */
export interface AgentModels {
  models: ModelChoice[];
  /** The row the agent calls its default, when it names one. */
  defaultModel?: ModelChoice;
}

/** One kind of agent the engine can drive. */
export interface AgentBackend {
  /** A short name for the log. */
  readonly name: string;
  readonly capabilities: AgentCapabilities;
  /** Make a session. The engine calls `start` on it. */
  create(params: AgentSessionParams, sink: SessionSink): AgentSession;
}
