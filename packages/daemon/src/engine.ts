import { randomBytes, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import { existsSync, statSync, rmSync, readdirSync, readFileSync, writeFileSync, mkdirSync, cpSync, openSync, readSync, closeSync } from "node:fs";
import type {
  Command, CommandEnvelope, Project, Run, RunMember, Thread, TimelineItem, ToolCallItem, ShellEvent, ThreadEvent,
  PanelView, ShellSnapshot, ThreadSnapshot, AppBuild, MachineInfo, MachineResources, ThreadExport, PermissionMode, ShellEventBody, ThreadEventBody,
  ThreadOrigin, SecretEntry, SecretWrite, TerminalEvent, TerminalInfo, TerminalSignal, ApprovalItem,
} from "@covey/protocol";
import { CHAT_MOVE_TOKEN_MS, COVEY_CHAT_LOCAL_ID, FLEET_CHAT_LOCAL_ID, chatLevel, projectChatLocalId, isChatProject, isUserClient, KNOWN_MODELS, MAX_THREAD_FILE_BYTES, MIN_CHAIN, TIMER_MAX_MS, TIMER_MIN_MS, localProjectError, localProjectId, threadIsBusy, threadModel, type AssistantMessageItem, type ThreadTimer, type ThreadUsageLimit,} from "@covey/protocol";
import { MAX_SHELL_COMMAND, MAX_TERMINAL_INPUT, MAX_TERMINALS, type ShellRunItem, type TitleSource } from "@covey/protocol";
import type { CopySettleAnswer, CopyShell, CopySource, SyncChanges, SyncPart } from "@covey/protocol";
import type { AdminReach, AskRelay, AskRelayAnswer, CheckInRelay, LatestTurn, PeerMachine } from "@covey/protocol";
import type { ClaudeInstall, ForgeLinks, ModelChoice, SetupRow } from "@covey/protocol";
import { versionWarning } from "./claudeBinary.js";
import { Db } from "./db.js";
import type { AgentBackend, AgentCapabilities, AgentModels, AgentSession, SessionSink } from "./agentSession.js";
// The one Claude import: the backend the engine builds when it is handed none.
import { claudeBackend, type QueryFactory } from "./claudeBackend.js";
import { acpBackend } from "./acpBackend.js";
import { acpAgent } from "./acpAgents.js";
import { SharedFiles, sharedEnv } from "./sharedFiles.js";
import { preambleFor, preambleWithoutPlugin, sharedNote } from "./plugin.js";
import { setupChecklist } from "./setup.js";
import { describeScope, Extensions, readScope } from "./extensions.js";
import { SourceRunner } from "./sources.js";
import { PanelRunner } from "./panels.js";
import { MAX_THREADS_PER_BATCH, briefOf, findProject, machineError } from "./newThread.js";
import { isSourceKind } from "./sourceConfig.js";
import type { ExtensionBundle, ExtensionInfo, SecretScope } from "@covey/protocol";
import { CHAT_CLIENT, adminCommandError, adminIsDestructive, adminKeyMatches, chatKey, describeDestructive, projectReachError } from "./chat.js";
import { applySecretWrites, projectSecretList, threadEnv, threadSecretList } from "./secrets.js";
import { keepFilePaths, redactDeep, redactor, unredactor } from "./redact.js";
import { threadFileTarget } from "./threadFiles.js";
import { normaliseRemote, projectSlug, repositoryNames, publishDirectory, listRemoteBranches, remoteUrl, currentBranch, createWorktree, removeWorktree, restoreWorktree, isGitRepo, gitInfo, defaultBranchRef, baseBranchRef, remoteHasBranch, isBranchName, cleanStartBase, cleanStartNote, cloneBare, fetchBranch, trackBranch, worktreePath, captureCheckpoint, diffCheckpoints, patchBetween, deleteCheckpointRefs, restoreTree, type CleanStart } from "./git.js";
import { materialiseAttachments, attachmentsDir, keepAttachmentFile, removeThreadFiles, reserveUploadPath, storeShownFiles, threadFilesDir, type ShownFile } from "./attachments.js";
import { resolveDefaultPermissionMode, saveMachineSettings, dataDir, sharedDir, defaultLiveSessionLimit, DEFAULT_SESSION_IDLE_MINUTES, SESSION_MEMORY_BYTES, fleetSetting, projectsDir, readPeers, savePeers } from "./config.js";
import { newCheckIn, asksReader } from "./checkIn.js";
import { CheckIns } from "./checkInRun.js";
import { peerFor, relayAsk, relayCheckIn, type RelayRpc } from "./peerRelay.js";
import { Copies } from "./copies.js";
import { CopySync } from "./copySync.js";
import { atRest, continuedFrom, conversationText, copyExport, copyShell, settledNote, settleState, wentOn, withFreeIds, type ThreadsOf } from "./copyContinue.js";
import { syncChanges, syncPart } from "./syncHeads.js";
import { generateTitle, fallbackTitle, issueTitle } from "./title.js";
import { ChainTracker, summariseActivity } from "./activity.js";
import { ThreadTerminal, TerminalError } from "./terminal.js";
import { ShellRun, shellTurnText } from "./shellRun.js";
import { summariseReply } from "./digest.js";
import { isAuthFailure, credentialStamp } from "./auth.js";
import { isUsageLimit, planUsageLimit, usageLimitNote, withoutReset, USAGE_LIMIT_MAX_ROUNDS } from "./usageLimit.js";
import { DECISION_PROVIDERS, DECISION_THRESHOLD_MIN, decisionThreshold, decisionThresholdOf, type DecisionAnswer, type DecisionPatch, type DecisionProvider, type DecisionReport } from "@covey/protocol";
import type { SharedFolder, DecisionSettings, Attachment, PullRequestAttachment, TurnDiff, ProjectGit, SlashCommandInfo, PathEntry, TurnUsage, UsageGroupBy, UsageQuery, UsageReport, RunIssue, RunPullRequest, AuditFinding, GateVerdict, MemberDiff, MergeParty, QueueEntryWire, QueuePosition, RegressionEvidence, RunMemberRef, RunMemberState, PullRequestWatch, WatchState, WatchRole, MergePolicy, MergeMethod, GitHubAction, GitHubItem, ReviewRequirement, ReviewerRecord, ReviewerState } from "@covey/protocol";
import { COVEY_EVENT_KINDS, reviewStanding, type CoveyEvent, type ExtensionOwner, type JournalEvent, type RuleTestReport } from "@covey/protocol";
import { cloneUrlsFor, GH_CWD } from "./repos.js";
import { builtinPreset } from "./integrate/builtin.js";
import { resolveLinks } from "./integrate/links.js";
import { presetForge, type Preset } from "./integrate/preset.js";
import { runForgeTest } from "./forgeTest.js";
import { forgeKind, UploadRefused, type CommentEntry, type Forge, type ForgeKind, type ForgeOptions } from "./integrate/forge.js";
import { AttachError, describeUploadFailure, placeAttachments, planAttachments, type UploadedAttachment } from "./integrate/attach.js";
import { gateMember } from "./integrate/gate.js";
import { buildQueue } from "./integrate/queue.js";
import { findingFor } from "./integrate/audit.js";
import { mergeMember } from "./integrate/merge.js";
import { unwrapMarkdown } from "./integrate/reflow.js";
import { askOrWhy, decisionReady, decisionRequestError, readAnswer, type Question } from "./decide.js";
import { DEFAULT_REVIEWS, MAX_REVIEWS, POSTED_KEPT, describeDropped, firstLine, reconcileReview, reviewBrief, reviewGate, tagComment, type ReviewVerdict } from "./integrate/review.js";
import { news, emptyCursor, describeNews, describeArchive, type NewsContext, asksForWork, endsWatch, splitForBudget, mergeReadiness, noChecksSettled, pollDelayMs, WATCH_MAX_MS, DEFAULT_MAX_ROUNDS, type WatchEvent } from "./integrate/news.js";
import { signComment } from "./integrate/sign.js";
import { timerNote, timerNoteText, timerTurn } from "./timer.js";
import { EventBus, draft, type ActionCall, type ActionOutcome, type EventDraft } from "./events.js";
import { matches, planBatch, rulesFor, type NewThreadAction, type Rule, type RuleSource, type RunAction } from "./rules.js";
import { pushBranch, readVerdict, type Verdict } from "./handlesRun.js";
import { gitTry } from "./git.js";
import { mergeRules } from "./ruleConfig.js";
import { COMMAND_TIMEOUT_MS, firstLine as outputLine, runCommand } from "./extensionCommand.js";
import { builtinActions, type NoteLine, type Shared } from "./eventActions.js";
import { eventOf, pullLink } from "./eventsOf.js";
import { askTurnText, escalatedNote, escalatedTurnText, goneReason, reminderTurnText, routeNeedsReminder, supervisorOf, type AskItem } from "./routeAsk.js";
import { findThreadProcesses, processLabels, stopProcesses, stoppedNote, stoppedPreface, type ThreadProcess } from "./threadProcesses.js";
import { SETUP_TURN, checkInEveryError, claudeReady, isCheckInEvery, cleanRemote, fleetOf, limitLeftLabel, projectPool, setupNote, threadNews, timerLabel } from "@covey/client";

/**
 * Why a covey admin command may not prompt the reader yet (#331). The words are
 * for the agent of the chat, which reads them as the command's failure.
 */
export const UNASKED = "this command prompts the reader, and the reader has not heard of it yet. Ask the reader in this conversation first, in one or two plain sentences: which work waits, what you want to do, and \"is that ok?\". Then end your turn, and run this command in the turn their answer starts";

/**
 * A setting that is on by default. Only the refusal is written down: a machine
 * that says nothing has it on, and `daemon.json` holds `false` alone.
 */
function onByDefault<K extends string>(key: K, value: boolean | null | undefined): Partial<Record<K, false | null>> {
  return value === undefined ? {} : { [key]: value === false ? false : null } as Record<K, false | null>;
}

export class EngineError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** A placed member, before anything has been dispatched to it. */
function newMember(init: import("@covey/protocol").RunMemberInit, now: string): RunMember {
  return {
    id: init.id,
    task: init.task,
    machineId: init.machineId,
    projectId: init.projectId,
    threadId: null,
    branch: null,
    worktreePath: null,
    pullRequest: null,
    state: "planned",
    note: init.note ?? null,
    resources: init.resources,
    brief: null,
    dispatchedAt: null,
    updatedAt: now,
    review: null,
  };
}

type ShellListener = (ev: ShellEvent) => void;
type ThreadListener = (threadId: string, ev: ThreadEvent) => void;
type TerminalListener = (terminalId: string, ev: TerminalEvent) => void;

/** How often the daemon looks for sessions nobody needs. */
const SWEEP_INTERVAL_MS = 30_000;

/** How often the daemon looks for a pull request watch that is due a poll. */
const WATCH_TICK_MS = 15_000;
/** How many relayed requests the supervisor's daemon remembers, to make one turn of a relay sent twice (#306). */
const RELAYED_MAX = 1000;

/**
 * The last of a token's life, in which covey treats it as gone.
 *
 * Claude Code refreshes the store when, and only when, the access token is
 * inside this window: `Date.now() + 300000 >= expiresAt`, read out of the
 * Claude Code 2.1.280. Ask earlier and the process answers
 * without rotating anything, so the session still starts on a token that is
 * about to die; ask later and the token is already dead. Five minutes is
 * therefore not a choice covey makes — it is the window Claude Code gives it,
 * and it moves only when that number moves.
 *
 * So covey does two things with this one number. A refresh it asks for is due
 * inside the window, where Claude Code will honour it. And a *resumed*
 * session, which cannot refresh, is released inside the window rather than
 * handed to a reader with minutes of life left in it.
 */
const EXPIRY_MARGIN_MS = 5 * 60_000;

/** Why a session goes when the token it copied is spent. */
const EXPIRED_NOTE = "This thread's session held an access token that is about to expire, and a resumed session cannot refresh one, so covey stopped it before it failed.";

/** The refusal of an act that a `worktree` run would race (#313). */
const HELD_REFUSAL = "a rule's command works in this thread's worktree; try again when it ends";

export interface EngineOptions {
  /** The port this daemon listens on, which a command of an extension is told so that `covey decide` finds it (#313). */
  port?: number;
  /** The peer list (#306). With none, the list on disk (`readPeers`). A test hands in its own. */
  peers?: () => PeerMachine[];
  /** Where the copies of the fleet's conversations are kept. With none, this daemon keeps no copy. */
  copiesDir?: string;
  /** How the copies reach another machine. A test hands in its own. */
  copyConnect?: (url: string) => Promise<RelayRpc>;
  /** How a request reaches a supervisor on another machine (#306). With none, `relayAsk` over the peer list. */
  relay?: (machineId: string, params: AskRelay) => Promise<AskRelayAnswer>;
  /** The same for a check-in. With none, `relayCheckIn` over the peer list. */
  relayCheckIn?: (machineId: string, params: CheckInRelay) => Promise<AskRelayAnswer>;
  /** The `fetch` the decision model is asked through (#206). A test hands in a stand-in. */
  decisionFetch?: typeof fetch;
  /** The agent that does the work (#246). With none, the engine builds the
   *  Claude Code backend from `spawn`. */
  backend?: AgentBackend;
  /** Where the extension directories are (#248). With none, `<COVEY_HOME>/extensions`. */
  extensionsDir?: string;
  /** Where the shared folders are. With none, `sharedDir()`. */
  sharedDir?: string;
  /** The backend for a thread that runs an ACP agent (#250), by agent id.
   *  With none, the engine builds `acpBackend` for each agent `acpAgents.ts`
   *  knows, and `thread.create` refuses any other id. */
  agentBackend?: (agentId: string) => AgentBackend;
  /** How a Claude session reaches the SDK, for the Claude backend the engine
   *  builds. A test hands in a stand-in, so nothing spawns a Claude
   *  subprocess. */
  spawn?: QueryFactory;
  /** How the engine reaches a project's forge and `git`, for a run, a watch
   *  and the item view. A test hands in a fake, so nothing reaches a forge
   *  and nothing opens a pull request. */
  forge?: (kind: ForgeKind, options: ForgeOptions) => Forge;
  /** How the first-run chat reads the setup checklist (#252). A test hands in
   *  rows, so nothing runs `claude auth status` on the machine under test. */
  setupChecklist?: () => Promise<SetupRow[]>;
  /** Plugin directories every session gets: the covey plugin with the `/covey`
   *  skill. `main.ts` finds it in the checkout; a test passes none. A session
   *  that gets the plugin also gets `COVEY_PREAMBLE`, the note that tells it to
   *  follow the skill. */
  plugins?: string[];
  /** The clock the idle sweep reads, in milliseconds. A test moves it by hand. */
  now?: () => number;
  /** Where the daemon writes its own lines. */
  log?: (m: string) => void;
  /**
   * Every machine token this daemon knows: its own, and each peer's (#319).
   * The redactor replaces each one in every item, every transcript line and
   * every shell's output, as it replaces a secret. `main.ts` hands in
   * `knownTokens`; a test passes none, or a list.
   */
  machineTokens?: () => string[];
  /** The fingerprint of the credential store. A test hands in a stand-in, so
   *  a rotation is a variable rather than a login. */
  credentialStamp?: () => Promise<string | null>;
  /** When the access token in the store expires, in milliseconds since the
   *  epoch, or `null` when the store cannot be read. `main.ts` hands in
   *  `credentialExpiry`; a test hands in a number. */
  credentialExpiry?: () => Promise<number | null>;
  /** Make Claude Code refresh the credential store, and resolve once a fresh
   *  process has answered on it. `main.ts` hands in `refreshCredentials`; a
   *  test hands in a stand-in, so nothing here reaches the API. A daemon
   *  without one cannot refresh, and a failure then ends at the note that
   *  names `claude auth login`. */
  refreshCredentials?: () => Promise<void>;
  /**
   * Listen on other addresses from now on. `main.ts` owns the listeners, so
   * it hands this in; the engine calls it when `machine.settings` changes
   * `bind`. It throws when the new addresses cannot be bound, and then the
   * old ones are listening again.
   */
  rebind?: (bind: string) => Promise<void>;
  /**
   * Ask this machine's Claude Code which models it offers. `main.ts` hands in
   * `readModels`; a test hands in a stand-in or nothing, so `pnpm test`
   * starts no Claude Code. A daemon without one keeps the fallback list.
   */
  readModels?: () => Promise<AgentModels | null>;
  /**
   * Which `claude` this machine runs, read again after a pick or an update
   * (`claudeInfo.ts`). A test hands in nothing, so `pnpm test` runs no
   * `claude --version`.
   */
  readClaude?: () => Promise<ClaudeInstall>;
}

/**
 * The daemon's brain. Owns the db, live sessions, sequencing and fan-out.
 * Commands mutate projections + append events in one transaction, then
 * listeners are notified (never before commit).
 */
export class Engine {
  private sessions = new Map<string, AgentSession>();
  /** When each live session was last of use, in milliseconds. The idle sweep
   *  and the live-session budget both read it. */
  private touchedAt = new Map<string, number>();
  /** Threads whose session this daemon released while they were idle, so the
   *  turn that starts one again can say where the wait comes from. Memory
   *  only: after a restart nothing here was released, it simply never ran. */
  private released = new Set<string>();
  private sweepTimer: NodeJS.Timeout | null = null;
  /** Turns waiting behind a running one, per thread. */
  private queues = new Map<string, { turnId: string; text: string; attachments: Attachment[] }[]>();
  /**
   * The threads a `worktree` run holds (#313). A message for one waits in the
   * queue, as behind a turn, and goes when the command ends.
   */
  private holds = new Set<string>();
  /** Who started a turn that has not begun yet (`LatestTurn.by`), by turn id. */
  private turnBy = new Map<string, NonNullable<LatestTurn["by"]>>();
  /** Tells each supervisor how the threads it spawned are doing (`checkInRun.ts`). */
  private readonly checkIns: CheckIns;
  /** The last note each `handles` rule wrote in each thread, so a held event that comes back each poll writes it once. */
  private handledNotes = new Map<string, string>();
  private shellListeners = new Set<ShellListener>();
  private terminalListeners = new Set<TerminalListener>();
  /**
   * The shell each thread has open (#10), by thread id — one apiece, so a
   * second reader of one thread looks at the same screen rather than at a
   * shell of their own in the same directory. A shell outlives the panel that
   * opened it and dies with the thread.
   */
  private terminals = new Map<string, ThreadTerminal>();
  /** The `!` commands running now, by the id of their stream. */
  private shellRuns = new Map<string, ShellRun>();
  private threadListeners = new Set<ThreadListener>();
  /** Per-item throttle for streaming upserts. */
  private streamTimers = new Map<string, { latest: TimelineItem; timer: NodeJS.Timeout }>();
  /**
   * The redactor of each thread (#126), built on first use and thrown away
   * when that thread's environment changes. `null` is an answer, not a miss:
   * it says this thread has no secret long enough to look for, and every item
   * it writes goes straight to the database.
   */
  private redactors = new Map<string, ((s: string) => string) | null>();
  /** Title queries in flight, so a requeue cannot start a second and a
   *  shutdown can cancel the one already running. */
  private titling = new Map<string, AbortController>();
  /**
   * The turn that gave each thread its title, and the text it was named from,
   * until that turn ends. A turn that fails gives the title back
   * (`unnameFailedTurn`), so the next turn names the thread. A failure is
   * never a name: "Not logged in · Please run /login" stayed on a thread
   * after the reader had logged in and the next turn had worked (#318).
   */
  private namedBy = new Map<string, { turnId: string; text: string }>();
  /** Which activity chain each item belongs to (#149). See `activity.ts`. */
  private chains = new ChainTracker();
  /** Chain sentences in flight, so a close cannot start a second query. */
  private summarising = new Map<string, AbortController>();
  /** `thread/action` of the action links that run now (#277): a second click waits for the first. */
  private actionsRunning = new Set<string>();
  /**
   * Threads whose last turn died on the credentials. `scheduled` holds the one
   * restart this daemon sends, so a second failure cannot make a thread talk
   * to itself; `spent` says that restart has gone and the next failure is the
   * user's to fix; `told` says the thread has been given the command that
   * fixes it. A turn that completes clears the entry.
   */
  private authRetry = new Map<string, "scheduled" | "spent" | "told">();
  /** The restarts waiting on their tick, so a shutdown can drop them. */
  private retryTimers = new Map<string, NodeJS.Timeout>();
  /**
   * When the plan's usage limit resets, as the last refusal on this machine
   * named it, or null when none has.
   *
   * One account is one limit, so a reset one thread read is every thread's
   * reset. It is a hint and not a record: a refusal that names its own time
   * beats it, it is used only while it is still ahead, and it is held in
   * memory because a daemon that has been off has no business believing a
   * number nobody has checked since.
   */
  private limitResetsAt: number | null = null;
  /** What the credential store looked like when we last read it. */
  private credStamp: string | null = null;
  /** When each live session's process started, in milliseconds. A failure
   *  from a process that started before the last refresh says nothing about
   *  the store as it is now. */
  private sessionStartedAt = new Map<string, number>();
  /** When the token a *resumed* session holds expires. The SDK hands such a
   *  session a copy of the store without the refresh token, so that token is
   *  the last one the process will ever have. A fresh session has no entry:
   *  it reads the real store and refreshes for itself. */
  private sessionExpiry = new Map<string, number>();
  /** A session that read the store as it is now failed on the credentials,
   *  so the next session must not start until Claude Code has refreshed. */
  private credStale = false;
  /** When the last refresh this daemon asked for answered, in milliseconds. */
  private credRefreshedAt = 0;
  /** The refresh in flight, so ten threads that fail at once ask for one. */
  private refreshing: Promise<void> | null = null;
  /** Session starts in flight, one per thread. */
  private starting = new Map<string, Promise<AgentSession>>();
  private watchTimer: NodeJS.Timeout | null = null;
  /** Threads whose watch is being polled right now, so a slow `gh` is not
   *  asked twice. */
  private polling = new Set<string>();
  /** Threads whose pull request merged while they were busy, to archive at the
   *  end of the turn. Memory only: a daemon that restarts leaves the thread on
   *  the screen, which is the safe way for this to fail. */
  private archivePending = new Set<string>();
  /** The reader's yes to a move of the chat, in memory: a restart makes the reader say it again (#270). */
  private moveTokens = new Map<string, { threadId: string; projectId: string; to: string; expiresAt: number; used: boolean }>();
  /** Claude Code: the agent of every thread that names no other, and the
   *  one whose models and credentials the machine reports. */
  private readonly backend: AgentBackend;
  /** The backend of each ACP agent a thread has asked for, built once. */
  private readonly agentBackends = new Map<string, AgentBackend>();
  /**
   * The key of the admin tier (#247). Made at start, held in memory, and given
   * to the covey chat's session alone (`ADMIN_KEY_ENV`). A restart makes a new
   * one, which costs nothing: every session dies with the daemon that started it.
   */
  private readonly adminKey = randomBytes(32).toString("hex");
  /**
   * The approvals the daemon asks itself, by request id: a delete from the
   * covey chat. A session's own approvals live in the session; these have no
   * session behind them, so `approval.respond` looks here first.
   */
  private daemonAsks = new Map<string, { item: ApprovalItem; settle: (status: "allowed" | "denied" | "expired") => void }>();
  /** The shared folders of this machine: one for each project, one for the fleet, one for all of covey. */
  readonly shared: SharedFiles;
  /** The copies of the conversations of the other machines of the fleet, or null for a daemon that keeps none. */
  readonly copies: Copies | null;
  private readonly copySync: CopySync | null;
  /** The threads that went on here and whose first machine has not answered yet. Kept in memory, so a tick reads no thread rows. */
  private unsettled = new Set<string>();
  /** The conversations being continued now, so two clients that ask together get one thread. */
  private continuing = new Map<string, Promise<{ threadId: string; projectId: string }>>();
  /** The extensions of this machine (#248): the directories, the scope records and the approvals. */
  readonly extensions: Extensions;
  /**
   * Where a decision becomes an event, the event is written to the journal, and
   * the rule table says what follows (#251, step 3).
   */
  readonly events: EventBus<Shared | undefined>;
  /** Runs the sources of the extensions this machine owns (#248, step 5). */
  private readonly sources: SourceRunner;
  /** Runs the panels of the extensions this machine owns (#249), and keeps their last answers. */
  private readonly panels: PanelRunner;
  private panelListeners = new Set<(panels: PanelView[]) => void>();
  private panelsSent = "";
  /** The thread as the clients last saw it, so `threadNews` can read a change. */
  private seenThreads = new Map<string, Thread>();
  /** The opening of a chat in flight, so two clients that ask at once get one thread. */
  private chatOpening: Promise<{ projectId: string; threadId: string; setup?: SetupRow[] }> | null = null;

  constructor(readonly db: Db, readonly machine: MachineInfo, private opts: EngineOptions = {}) {
    this.backend = opts.backend ?? claudeBackend(db, opts.spawn);
    this.extensions = new Extensions(db, opts.extensionsDir ?? join(dataDir(), "extensions"), (m) => opts.log?.(m), () => this.machine.name, () => this.machine.machineId, () => this.machine.settings.fleet ?? null);
    this.shared = new SharedFiles(db, opts.sharedDir ?? sharedDir(), () => this.machine.settings.fleet);
    this.copies = opts.copiesDir ? new Copies(opts.copiesDir) : null;
    this.copySync = this.copies && new CopySync({
      copies: this.copies, machineId: machine.machineId, fleet: () => this.machine.settings.fleet,
      enabled: () => this.machine.settings.keepCopies !== false, peers: () => this.peers(),
      owed: () => this.owedMachines(),
      answered: (id, call) => this.settleContinued(id, call),
      ...(opts.copyConnect ? { connect: opts.copyConnect } : {}), now: () => this.now(), log: (m) => opts.log?.(m),
    });
    this.copySync?.start();
    this.events = this.makeEventBus();
    this.sources = new SourceRunner({ db, extensions: this.extensions, now: () => this.now(), emit: (d) => this.events.emit(d), changed: () => this.publishExtensions(), log: (m) => opts.log?.(m) });
    this.panels = new PanelRunner({ db, extensions: this.extensions, now: () => this.now(), journal: (kind, limit) => this.db.listEvents({ kind, limit }), changed: () => this.publishPanels(), log: (m) => opts.log?.(m) });
    this.checkIns = this.makeCheckIns();
    this.events.start();
    // Anything that was running when we last exited is now idle.
    for (const t of db.listThreads()) {
      if (t.continuedFrom && !t.continuedFrom.settled) this.unsettled.add(t.id);
      const queued = db.flaggedUserItems(t.id, "queued");
      if (queued.length) this.queues.set(t.id, queued.map((i) => ({ turnId: i.turnId!, text: (i as any).text, attachments: (i as any).attachments ?? [] })));
      // A message folded into a turn that no longer exists was never read. It
      // keeps its place in the transcript, but nothing is coming for it.
      for (const i of db.flaggedUserItems(t.id, "folded")) { delete (i as any).folded; db.putItem(i); }
      const latestTurn = t.latestTurn?.state === "running" ? { ...t.latestTurn, state: "interrupted" as const, completedAt: new Date().toISOString() } : t.latestTurn;
      if (t.status !== "idle" && t.status !== "error" || latestTurn !== t.latestTurn) this.db.putThread({ ...t, status: "idle", latestTurn, queuedTurns: queued.length });
    }
    for (const item of db.runningShellItems()) this.endShellItem(item);
    this.expireDaemonAsks();
    // `unref` so the sweep never holds the process open: a daemon with no work
    // left must still exit, and a test must not wait on this timer.
    this.sweepTimer = setInterval(() => { this.sweepSessions(); void this.checkCredentials(); }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
    // The watches live in the thread rows, so a restart resumes every one of
    // them from its cursor: the tick reads the rows, and nothing is re-armed.
    // A thread's own timer rides on the same tick, for the same reason
    // and with no timer of its own: it is a row to read, a timer is a minute
    // at its shortest, and a second interval would wake a sleeping daemon
    // every few seconds to find nothing.
    this.watchTimer = setInterval(() => { void this.pollWatches(); void this.fireTimers(); void this.fireRoutes(); void this.fireCheckIns(); void this.fireLimits(); void this.fireSources(); void this.firePanels(); }, WATCH_TICK_MS);
    this.watchTimer.unref?.();
    // What the two session limits resolve to here. A client reads `null` as
    // "the default" and cannot name it: the live ceiling comes from this
    // machine's memory. So say it once now, and again whenever it changes.
    this.publishSessionBudget();
    this.publishExtensions(false);
    this.refreshDecisionKey();
  }

  /** What changes once settings are written: the limits apply, and the key indicator follows the name. */
  private afterSettings() {
    this.publishSessionBudget();
    this.sweepSessions();
    this.refreshDecisionKey();
  }

  /**
   * The key of the decision model, or `undefined`. The machine's own secret
   * wins; then the secret of the thread's project, which is where a reader who
   * works in one project sets it. Never logged, never put in a note.
   */
  private decisionKey(name: string, projectId: string): string | undefined {
    return this.db.secretValues("machine", "")[name] ?? this.db.secretValues("project", projectId)[name];
  }

  /**
   * `covey decide` (#313): ask the machine's decision model, for an extension
   * command or an agent. The daemon holds the key and calls the host, so the
   * caller gets the answers and never the key. Every failure is one sentence
   * that names the cause, and none of them holds the key or a body.
   */
  async decisionAsk(callerThread: string, state: unknown, questions: unknown): Promise<DecisionReport> {
    const cfg = this.machine.settings.decisions;
    const fail = (why: string): never => {
      this.opts.log?.(`decision.ask refused thread=${callerThread.slice(0, 8) || "-"}: ${why}`);
      throw new EngineError("decision", why);
    };
    if (!cfg) return fail("this machine has no decision model; the covey chat sets one with covey admin decisions");
    if (!decisionReady(cfg)) { const d: DecisionSettings = cfg; return fail(`the decision model of this machine is not set up (${!d.baseUrl ? "no base URL" : !d.model ? "no model" : "no key name"})`); }
    const bad = decisionRequestError(state, questions);
    if (bad) return fail(bad);
    const t = callerThread ? this.db.getThread(callerThread) : null;
    const key = this.decisionKey(cfg.secret, t?.projectId ?? "");
    if (!key) return fail(`the key ${cfg.secret} is not set on this machine${t ? " or on this thread's project" : ""}`);
    const qs = questions as Record<string, Question>;
    const asked = await askOrWhy(cfg, key, { state, questions: qs }, this.opts.decisionFetch ? { fetch: this.opts.decisionFetch } : {});
    if ("why" in asked) return fail(redactKey(asked.why, key));
    const threshold = decisionThreshold(cfg);
    const answers: Record<string, DecisionAnswer> = {};
    for (const [name, q] of Object.entries(qs)) answers[name] = readAnswer(q, asked.answers[name]!, threshold);
    this.opts.log?.(`decision.ask thread=${callerThread.slice(0, 8) || "-"} questions=${Object.keys(qs).length} model=${cfg.model}`);
    return { model: cfg.model, threshold, answers };
  }

  /** Whether the key the decision model names is set on the machine or on any project, for the clients to say so. */
  private refreshDecisionKey(emit = false) {
    const name = this.machine.settings.decisions?.secret;
    const set = !!name && (this.db.secretKeys("machine", "").includes(name) || this.db.listProjects().some((p) => this.db.secretKeys("project", p.id).includes(name)));
    if (emit && this.machine.decisionKeySet === set) return;
    this.machine.decisionKeySet = set;
    if (emit) this.emitShell({ kind: "machine.updated", machine: this.machine });
  }

  /** Where this daemon keeps its clones: what the machine reports, else the default. */
  get projectsDir(): string { return this.machine.projectsDir ?? projectsDir(); }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /**
   * The bus, with the built-in actions and today's rule table. The table is
   * read again for every batch, because a setting such as `archiveOnMerge`
   * changes it while the daemon runs.
   */
  private makeEventBus(): EventBus<Shared | undefined> {
    const actions = builtinActions({
      note: (id, tone, text) => this.note(id, tone, text),
      archiveWhenIdle: (id) => this.archiveWhenIdle(id),
      sendTurn: async (id, text, by) => {
        const turnId = randomUUID();
        if (by) this.turnBy.set(turnId, by);
        await this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: id, turnId, text, system: true });
      },
    });
    return new EventBus<Shared | undefined>({
      db: this.db,
      now: () => this.now(),
      rules: (id, first) => this.rulesOf(id, first),
      handlers: { ...actions, run: (call) => this.runAction(call), newThread: (call) => this.newThreadAction(call), refresh: (call) => this.refreshAction(call) },
      // A rule's command may run for ten minutes; the act that made its event must not wait for it (#300).
      background: ["run"],
      machine: () => ({ id: this.machine.machineId, fleet: this.machine.settings.fleet ?? null }),
      project: (id) => {
        const t = this.db.getThread(id);
        const p = t && this.db.getProject(t.projectId);
        return p ? projectPool(p) ?? p.id : null;
      },
      warn: (id, text, ev) => this.warnAbout(id, text, ev),
      redact: (id, v) => this.redact(id, v),
      log: this.opts.log,
    });
  }

  /**
   * The rule table in force for one thread (#251, step 4): the default table
   * with the machine's settings read in, then the approved rules of each scope
   * that reaches the thread's project, the narrowest winning for each id.
   */
  private rulesOf(threadId: string, first?: JournalEvent): Rule[] {
    const base = rulesFor(this.machine.settings);
    // An event a source printed has no thread: it is read in the scope of its own extension.
    if (!threadId && first && "sourceId" in first) return mergeRules(base, this.extensions.rulesIn(this.extensions.scopeCtxOf(first.source, fleetOf(this.machine.settings.fleet))).sets);
    const t = this.db.getThread(threadId);
    const p = t && this.db.getProject(t.projectId);
    if (!p) return base;
    return mergeRules(base, this.extensions.rulesFor(p, fleetOf(this.machine.settings.fleet)).sets);
  }

  /**
   * The `run` action: one command of an approved extension, once for each
   * event the rule matched. The event goes on stdin as JSON and no value goes
   * into a string a shell reads. What the command prints goes through the
   * thread's redactor before anything is written. A failure throws, and the
   * bus leaves covey's decision standing and writes the note.
   */
  private async runAction(call: ActionCall<Shared | undefined>): Promise<ActionOutcome> {
    const { run, source } = call.planned;
    if (!run || !source) return { state: "skipped", detail: "the rule gave no command" };
    if (run.handles) return this.handlesAction(call, run, source);
    const prepared = this.extensions.prepareRun(source, run.run);
    const thread = call.events[0]!.thread;
    // The thread's own secrets, and the machine secrets this command was given.
    const own = redactor(prepared.env);
    const scrub = (text: string) => { const a = this.redact(thread, text); return own ? own(a) : a; };
    let last = "";
    for (const ev of call.events) {
      try {
        const out = await runCommand({ argv: prepared.argv, cwd: prepared.cwd, env: prepared.env, stdin: JSON.stringify(ev), timeoutMs: run.timeoutMs ?? COMMAND_TIMEOUT_MS, maxBytes: 1024 * 1024 });
        last = outputLine(scrub(out.stdout));
      } catch (e: unknown) {
        throw new Error(scrub(e instanceof Error ? e.message : String(e)));
      }
    }
    return { state: "done", detail: scrub(last).slice(0, 200) || undefined };
  }

  /**
   * A `handles` run (#313): the batch waits for it, and its last line says
   * whether it handled the event. A handled event takes no more actions of the
   * batch, and covey writes a note, so nothing is handled in silence. Any
   * failure is "not handled": the batch goes on as it would without the rule.
   */
  private async handlesAction(call: ActionCall<Shared | undefined>, run: RunAction, source: RuleSource): Promise<ActionOutcome> {
    const prepared = this.extensions.prepareRun(source, run.run);
    const handled: string[] = [];
    const details: string[] = [];
    for (const ev of call.events) {
      const r = await this.handleOne(call, ev, run, prepared);
      if (r.handled) handled.push(ev.id);
      details.push(r.detail);
    }
    return { state: "done", detail: details.join("; ").slice(0, 300), handled };
  }

  /** One event of a `handles` run. Never throws: a failure is a note and "not handled". */
  private async handleOne(call: ActionCall<Shared | undefined>, ev: JournalEvent, run: RunAction, prepared: { argv: string[]; cwd: string; env: Record<string, string> }): Promise<{ handled: boolean; detail: string }> {
    const label = `${run.run.join(" ")}`;
    const t = ev.thread ? this.db.getThread(ev.thread) : null;
    const where = run.worktree ? this.worktreeOf(t) : null;
    if (run.worktree && "skip" in where!) return { handled: false, detail: `not run: ${where!.skip}` };
    const wt = where && "cwd" in where ? where : null;
    const own = redactor(prepared.env);
    const scrub = (text: string) => { const a = ev.thread ? this.redact(ev.thread, text) : text; return own ? own(a) : a; };
    const env: Record<string, string> = {
      ...prepared.env,
      ...(ev.thread ? { COVEY_THREAD_ID: ev.thread } : {}),
      ...(this.opts.port ? { COVEY_PORT: String(this.opts.port) } : {}),
      ...(wt ? { COVEY_WORKTREE: wt.cwd, COVEY_BRANCH: wt.branch, COVEY_BASE: wt.base, GIT_TERMINAL_PROMPT: "0", ...(process.env.GIT_SSH_COMMAND ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }) } : {}),
    };
    if (wt) this.holds.add(wt.thread);
    let verdict: Verdict;
    let pushed = "";
    try {
      const before = wt ? await gitTry(wt.cwd, ["rev-parse", "HEAD"]) : null;
      try {
        const out = await runCommand({ argv: prepared.argv, cwd: wt?.cwd ?? prepared.cwd, env, stdin: JSON.stringify(ev), timeoutMs: run.timeoutMs ?? COMMAND_TIMEOUT_MS, maxBytes: 1024 * 1024 });
        verdict = readVerdict(scrub(out.stdout));
      } catch (e: unknown) {
        verdict = { handled: false, note: null, turn: null, push: false, unread: scrub(e instanceof Error ? e.message : String(e)) };
      }
      if (verdict.push) {
        // A command that said "push this" relies on the push: without it, the event is not handled.
        const p = !wt ? { ok: false as const, why: "a push is only for a run with \"worktree\": true", undone: false }
          : !before?.ok ? { ok: false as const, why: "git could not read the head before the command ran", undone: false }
          : await pushBranch(wt.cwd, wt.branch, wt.base, before.out);
        if (p.ok) pushed = p.head;
        else verdict = { ...verdict, handled: false, note: `Covey did not push${wt ? ` ${wt.branch}` : ""}: ${scrub(p.why)}.${p.undone ? " The command's commits are undone." : ""}`, unread: null };
      }
    } finally {
      if (wt) { this.holds.delete(wt.thread); void this.startQueued(wt.thread); }
    }
    this.tellVerdict(call, ev, verdict, label);
    const detail = verdict.unread ? `not handled: ${verdict.unread}` : `${verdict.handled ? "handled" : "not handled"}${pushed ? `, pushed ${pushed}` : ""}`;
    return { handled: verdict.handled, detail: detail.slice(0, 200) };
  }

  /**
   * True while a turn runs or a `worktree` run holds the thread (#313). An act
   * that removes, copies or empties the thread waits for both: the command
   * works in that directory, and its push is still to come.
   */
  private heldOrRunning(t: Thread): boolean {
    return t.latestTurn?.state === "running" || this.holds.has(t.id);
  }

  /** Forget the notes the `handles` rules wrote in a thread that is gone. */
  private forgetHandledNotes(threadId: string): void {
    for (const k of this.handledNotes.keys()) if (k.startsWith(`${threadId}/`)) this.handledNotes.delete(k);
  }

  /** The worktree a `worktree` run works in, or why it does not run. */
  private worktreeOf(t: Thread | null | undefined): { thread: string; cwd: string; branch: string; base: string } | { skip: string } {
    if (!t || t.movedTo || t.archivedAt || !t.worktreePath) return { skip: "the event's thread has no worktree on this machine" };
    if (threadIsBusy(t) || this.holds.has(t.id)) return { skip: "the thread is working, and its worktree is its own" };
    const p = this.db.getProject(t.projectId);
    const branch = t.reviewOf?.branch ?? t.pullRequest?.branch ?? t.branch ?? "";
    const base = t.reviewOf?.base ?? t.pullRequest?.base ?? p?.baseBranch ?? "";
    return { thread: t.id, cwd: t.worktreePath, branch, base };
  }

  /**
   * Tell the reader what a `handles` run decided. A handled event always
   * writes a note; a note that a held event wrote on the poll before is not
   * written again. A `turn` line goes under the heading of the turn.
   */
  private tellVerdict(call: ActionCall<Shared | undefined>, ev: JournalEvent, v: Verdict, label: string): void {
    if (!ev.thread) {
      if (v.unread) this.warnAbout("", `The rule ${call.rule} could not decide about ${ev.kind}: ${v.unread}. Covey goes on as before.`, ev);
      return;
    }
    const ext = call.planned.source?.extension ?? "an extension";
    const text = v.handled
      ? v.note ?? `The rule ${call.rule} of the extension ${ext} handled ${ev.kind}, so covey sends no turn for it.`
      : v.unread ? `The rule ${call.rule} of the extension ${ext} could not decide about ${ev.kind} (${label}): ${v.unread}. Covey goes on as before.` : v.note;
    if (text) {
      const key = `${ev.thread}/${call.rule}`;
      if (this.handledNotes.get(key) !== text) {
        this.handledNotes.set(key, text);
        const t = this.db.getThread(ev.thread);
        const tone = v.unread ? "warning" : "info";
        for (const id of [ev.thread, t?.hidden ? t.reviewOf?.authorThreadId : undefined]) if (id && this.db.getThread(id)) this.note(id, tone, text);
      }
    }
    if (!v.handled && v.turn) call.shared?.lead?.(v.turn);
  }

  /**
   * Run the action of a link the reader clicked (#277).
   *
   * Three things make it safe. The caller is a client the reader drives: the
   * server refuses this from a connection that names a thread. The command
   * comes from the manifest of an approved extension and never from the reply,
   * which names only the id. And the run follows a `run` action's rules: a
   * copy of the bytes that were hashed, an argument list, a time limit, the
   * secrets the manifest names, and the output through the redactor. The
   * click is written to the journal before the command starts, and the result
   * is a note in the thread.
   */
  async runActionLink(threadId: string, actionId: string): Promise<{ extension: string; label: string; output: string }> {
    const t = this.db.getThread(threadId);
    if (!t || t.movedTo || t.archivedAt) throw new EngineError("not_found", "this thread is not here to run an action in");
    const key = `${threadId}/${actionId}`;
    if (this.actionsRunning.has(key)) throw new EngineError("conflict", `the action ${actionId} is still running in this thread`);
    const p = this.db.getProject(t.projectId);
    const found = this.extensions.findAction(p ?? null, fleetOf(this.machine.settings.fleet), actionId);
    const { def } = found;
    const prepared = this.extensions.prepareRun({ extension: found.extension, hash: found.hash }, def.run);
    this.actionsRunning.add(key);
    try {
      await this.events.emit([draft("action.clicked", threadId, { extension: found.extension, action: def.id, label: def.label })], {});
      const own = redactor(prepared.env);
      const scrub = (text: string) => { const a = this.redact(threadId, text); return own ? own(a) : a; };
      try {
        const out = await runCommand({ argv: prepared.argv, cwd: prepared.cwd, env: prepared.env, stdin: "{}", timeoutMs: def.timeoutMs, maxBytes: 1024 * 1024 });
        const line = outputLine(scrub(out.stdout)).slice(0, 200);
        this.note(threadId, "info", `${def.label}: done${line ? ` — ${line}` : ""}`);
        return { extension: found.extension, label: def.label, output: line };
      } catch (e: unknown) {
        const why = scrub(e instanceof Error ? e.message : String(e)).slice(0, 300);
        this.note(threadId, "warning", `${def.label}: failed — ${why}`);
        throw new EngineError("internal", `${def.label} failed: ${why}`);
      }
    } finally {
      this.actionsRunning.delete(key);
    }
  }

  /** A warning for a thread; for an event of a source, which has none, the row of the source says it. */
  private warnAbout(threadId: string, text: string, ev?: JournalEvent): void {
    if (threadId) return this.note(threadId, "warning", text);
    if (ev && "sourceId" in ev && ev.sourceId) this.sources.notice(ev.source, ev.sourceId, text);
    this.opts.log?.(`events: ${text}`);
  }

  /** Run the sources of this machine that are due. Each one runs on the owner machine and nowhere else. */
  fireSources(): Promise<string[]> {
    return this.sources.tick().catch((e: unknown) => { this.opts.log?.(`sources: ${e instanceof Error ? e.message : String(e)}`); return []; });
  }

  /** Run the panels of this machine that are due. Each one runs on the owner machine and nowhere else. */
  firePanels(): Promise<string[]> {
    return this.panels.tick().catch((e: unknown) => { this.opts.log?.(`panels: ${e instanceof Error ? e.message : String(e)}`); return []; });
  }

  /**
   * The `refresh` action (#249): run the panel the rule names, of the rule's
   * own extension, now. Once for a batch, whatever number of events matched.
   * A machine that is not the owner runs nothing and says where it runs.
   */
  private async refreshAction(call: ActionCall<Shared | undefined>): Promise<ActionOutcome> {
    const id = call.planned.refresh;
    const ext = call.planned.source?.extension;
    if (!id || !ext) return { state: "skipped", detail: "the rule named no panel" };
    return this.panels.refresh(ext, id);
  }

  /** The panels of this machine, with the last answer of each. */
  panelViews(): PanelView[] {
    return this.extensions.list().flatMap((e) => e.panels ?? []);
  }

  /** Be told whenever the panels change. The caller reads `panelViews()` for the first answer. */
  onPanels(cb: (panels: PanelView[]) => void): () => void {
    this.panelListeners.add(cb);
    return () => { this.panelListeners.delete(cb); };
  }

  /** Send the panels to every listener, when they are not what the last send said. */
  private publishPanels(): void {
    const views = this.panelViews();
    const json = JSON.stringify(views);
    if (json === this.panelsSent) return;
    this.panelsSent = json;
    for (const cb of this.panelListeners) cb(views);
  }

  /**
   * The `newThread` action (#248, step 5): one thread for each event the rule
   * matched, in the project the rule names, with `data.brief` as its first
   * message. A failure throws, so the bus journals it, leaves a note, and goes
   * on; the events that did make a thread keep it.
   */
  private async newThreadAction(call: ActionCall<Shared | undefined>): Promise<ActionOutcome> {
    const named = call.planned.newThread as NewThreadAction["newThread"] | undefined;
    if (!named) return { state: "skipped", detail: "the rule gave no project" };
    const here = { id: this.machine.machineId, name: this.machine.name };
    const wrong = machineError(named.machine, here);
    if (wrong) throw new Error(wrong);
    const p = findProject(this.db.listProjects(), named.project);
    if ("error" in p) throw new Error(p.error);
    const made: string[] = [];
    const failed: string[] = [];
    let skipped = 0;
    for (const ev of call.events) {
      if (made.length >= MAX_THREADS_PER_BATCH) { skipped++; continue; }
      const brief = briefOf(ev);
      if (typeof brief !== "string") { failed.push(brief.error); continue; }
      try {
        const threadId = randomUUID();
        await this.dispatch({ commandId: randomUUID(), type: "thread.create", projectId: p.id, threadId, sessionId: randomUUID(), origin: { by: "agent", client: `covey source ${ev.source}` } });
        made.push(threadId);
        await this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId, turnId: randomUUID(), text: brief });
      } catch (e: unknown) {
        failed.push(`${ev.kind}${"key" in ev && ev.key ? ` (${ev.key})` : ""}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (skipped) failed.push(`${skipped} more were not started: one batch starts at most ${MAX_THREADS_PER_BATCH} threads, and each is a Claude session`);
    if (failed.length) throw new Error(`${made.length} of ${call.events.length} threads were made; ${failed.join("; ")}`);
    return { state: "done", detail: `${made.length} thread${made.length === 1 ? "" : "s"} in ${p.title}` };
  }

  /** `covey rule test`: which rules match one event, and which acts would run. Nothing runs. */
  ruleTest(threadId: string, e: { kind: string; data?: Record<string, unknown> }): RuleTestReport {
    const t = this.db.getThread(threadId);
    const p = t && this.db.getProject(t.projectId);
    if (!t || !p) throw new EngineError("not_found", `no thread ${threadId}`);
    const isCovey = (COVEY_EVENT_KINDS as readonly string[]).includes(e.kind);
    if (!isCovey && !isSourceKind(e.kind)) throw new EngineError("bad_request", `${e.kind} is not an event kind; the kinds are ${COVEY_EVENT_KINDS.join(", ")}, and <extension>.<kind> for an event a source prints`);
    const where = this.machine;
    // An event a source prints is read in the scope of its own extension, as a real one is.
    const owner = isCovey ? null : this.extensions.list().filter((x) => e.kind.startsWith(`${x.name}.`)).sort((a, b) => b.name.length - a.name.length)[0] ?? null;
    const ev = { id: "rule-test", kind: e.kind, at: new Date(this.now()).toISOString(), source: owner ? owner.name : "covey", ...(owner ? { sourceId: "rule-test", key: "rule-test" } : {}), machine: where.machineId, fleet: where.settings.fleet ?? null, project: projectPool(p) ?? p.id, thread: owner ? "" : t.id, batch: "rule-test", cause: null, links: [], data: e.data ?? {} } as unknown as JournalEvent;
    const found = owner ? this.extensions.rulesIn(this.extensions.scopeCtxOf(owner.name, fleetOf(where.settings.fleet))) : this.extensions.rulesFor(p, fleetOf(where.settings.fleet));
    const table = mergeRules(rulesFor(where.settings), found.sets);
    const matched = table.filter((r) => matches(r, ev)).map((r) => ({ rule: r.id, source: r.source ? `the extension ${r.source.extension}` : "the default table", actions: r.do.map((a) => (typeof a === "string" ? a : "run" in a ? `run ${a.run.join(" ")}` : "refresh" in a ? `refresh ${a.refresh}` : `newThread ${a.newThread.project}`)) }));
    const plan = planBatch(table, [ev], new Set()).map((a) => ({ rule: a.rule, action: a.label, events: a.events.length }));
    const runsOn = owner?.sources?.[0] ? `a source of the extension ${owner.name}, which runs on ${owner.owner?.name ?? this.machine.name}` : undefined;
    return { event: { kind: e.kind, data: (e.data ?? {}) as Record<string, unknown> }, matched, plan, notInForce: found.notInForce, ...(runsOn ? { from: runsOn } : {}) };
  }

  /**
   * Tell every client a thread changed, and say what the change is worth:
   * `threadNews` runs here as well as in the clients, so `thread.done`,
   * `thread.failed` and `thread.waiting` are events. It reads a change and
   * never a state, so the first row of a thread this daemon has seen says
   * nothing — which is also what keeps a restart from announcing history.
   */
  /** Emit from a caller that cannot wait. A journal write that throws is logged, never an unhandled rejection. */
  private emitQuietly(drafts: EventDraft[], opts?: Parameters<EventBus<Shared | undefined>["emit"]>[1]): void {
    this.events.emit(drafts, opts).catch((e: unknown) => this.opts.log?.(`events: could not emit ${drafts.map((d) => d.kind).join(",")}: ${e instanceof Error ? e.message : String(e)}`));
  }

  private emitUpserted(t: Thread): number {
    const prev = this.seenThreads.get(t.id);
    this.seenThreads.set(t.id, structuredClone(t));
    const seq = this.emitShell({ kind: "thread.upserted", thread: t });
    const news = prev ? threadNews(prev, t) : null;
    const kind = news?.mark === "done" ? "thread.done" : news?.mark === "error" ? "thread.failed" : news?.mark === "approval" ? "thread.waiting" : null;
    if (news && kind) this.emitQuietly([draft(kind, t.id, { lead: news.lead, title: t.title })]);
    return seq;
  }

  onShell(l: ShellListener) { this.shellListeners.add(l); return () => this.shellListeners.delete(l); }
  onThread(l: ThreadListener) { this.threadListeners.add(l); return () => this.threadListeners.delete(l); }

  // ---- snapshots ------------------------------------------------------------

  shellSnapshot(): ShellSnapshot {
    return { seq: this.db.shellSeq(), machine: this.machine, projects: this.db.listProjects().map((p) => this.projectOut(p)), threads: this.db.listThreads(), runs: this.db.listRuns() };
  }

  /**
   * Publish what the daemon read about its own machine. The probe runs a
   * program per tool, so it happens after the listener binds rather than
   * before it; this is how the answer reaches clients that are already here.
   */
  setResources(resources: MachineResources) {
    this.machine.resources = resources;
    this.emitShell({ kind: "machine.updated", machine: this.machine });
  }

  /**
   * What `/apk` hands over now, after a build on this machine (#185).
   *
   * Quiet when nothing moved: a build reports progress many times and only the
   * last of those changes the file, and a `machine.updated` per message would
   * repaint every client's machine list for half an hour.
   */
  setAppBuild(build: AppBuild | null) {
    if (!build || this.machine.appBuild?.builtAt === build.builtAt) return;
    this.machine.appBuild = build;
    this.emitShell({ kind: "machine.updated", machine: this.machine });
  }

  /**
   * The models this machine's Claude Code offers, for a caller that holds no
   * `MachineInfo`. The fallback list stands in until the first read answers,
   * so a picker is never empty.
   */
  models(): ModelChoice[] {
    return this.machine.models ?? KNOWN_MODELS;
  }

  /**
   * Read the model list from the install and publish it.
   *
   * It runs behind the listener, the way the machine's resources do, because
   * it starts a Claude Code process. Clients that are already here get the
   * answer as a `machine.updated` push; a client that arrives first reads the
   * fallback list and is corrected by that push a moment later.
   *
   * Quiet on failure: a machine that cannot say keeps the fallback list, which
   * is a shorter picker rather than no picker.
   */
  async refreshModels(): Promise<void> {
    if (!this.backend.capabilities.models || !this.opts.readModels) return;
    const read = await this.opts.readModels().catch(() => null);
    if (!read) return;
    this.machine.models = read.models;
    if (read.defaultModel) this.machine.claudeDefaultModel = read.defaultModel;
    this.emitShell({ kind: "machine.updated", machine: this.machine });
  }

  /**
   * Record the Claude Code version a session reported, and warn when it is
   * outside the range the Agent SDK was tested with. The warning goes to the
   * log once per version and to the control panel on `claudeInstall`.
   */
  private noteClaudeVersion(version: string) {
    this.machine.claudeCodeVersion = version;
    const install = this.machine.claudeInstall;
    if (!install) return;
    const warning = versionWarning(version, install.tested);
    const { warning: _old, ...rest } = install;
    this.machine.claudeInstall = { ...rest, version, ...(warning ? { warning } : {}) };
    if (warning) this.opts.log?.(`claude: ${warning}`);
  }

  /**
   * Read which `claude` this machine runs again, after a pick or a
   * `claude update`, and tell every client. A new version reads the models
   * again, as a session that reports one does.
   */
  async refreshClaude(): Promise<ClaudeInstall | null> {
    if (!this.opts.readClaude) return null;
    const install = await this.opts.readClaude();
    const moved = install.version !== this.machine.claudeCodeVersion;
    this.machine.claudeInstall = install;
    if (install.version) this.machine.claudeCodeVersion = install.version;
    else delete this.machine.claudeCodeVersion;
    if (install.warning) this.opts.log?.(`claude: ${install.warning}`);
    if (moved && install.version && this.opts.readModels) await this.refreshModels();
    else this.emitShell({ kind: "machine.updated", machine: this.machine });
    return install;
  }

  threadSnapshot(threadId: string, limit = 200, beforeSeq?: number): ThreadSnapshot {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new EngineError("not_found", `thread ${threadId} not found`);
    const { items, hasMore } = this.db.listItems(threadId, limit, beforeSeq);
    // include any throttled-but-unflushed streaming state
    for (const [, s] of this.streamTimers) {
      if (s.latest.threadId !== threadId) continue;
      const idx = items.findIndex((i) => i.id === s.latest.id);
      if (idx >= 0) items[idx] = s.latest; else items.push(s.latest);
    }
    return { seq: this.db.threadSeq(threadId), thread, items, hasMore, commands: this.commandsFor(thread) };
  }

  /**
   * The `/` menu for a thread: its own list once a session reported one, else
   * the list lent from a sibling thread (`Db.lentCommands`). A thread that has
   * never run gets a menu this way, and the first message is the one that
   * most often names a skill. `null` only while no session on the machine has
   * ever reported a list.
   */
  private commandsFor(thread: Thread): SlashCommandInfo[] | null {
    return this.db.threadCommands(thread.id) ?? this.db.lentCommands(thread.projectId);
  }

  // ---- emit helpers ---------------------------------------------------------

  private emitShell(ev: ShellEventBody): number {
    if (ev.kind === "project.upserted") ev = { ...ev, project: this.projectOut(ev.project) };
    const full = this.db.appendShellEvent(ev);
    queueMicrotask(() => { for (const l of this.shellListeners) l(full); });
    return full.seq;
  }

  private emitThread(threadId: string, ev: ThreadEventBody): number {
    const seq = this.db.nextThreadSeq(threadId);
    const full = { ...ev, seq } as ThreadEvent;
    this.db.appendThreadEvent(threadId, full);
    queueMicrotask(() => { for (const l of this.threadListeners) l(threadId, full); });
    return seq;
  }

  /**
   * The model a session of this thread runs: its own choice, else its
   * project's, else this machine's. `null` lets Claude Code choose.
   */
  private modelFor(t: Thread): string | null {
    return threadModel(t, this.db.getProject(t.projectId), this.machine.settings).model;
  }

  /**
   * The model a session of this thread starts on. The project's and the
   * machine's choices are models of the agent that reports them (`models`),
   * so an agent that reports none runs the thread's own choice or its own
   * default (#250): `opus` means nothing to OpenCode.
   */
  private sessionModel(t: Thread, caps: AgentCapabilities): string | null {
    return caps.models ? this.modelFor(t) : t.model;
  }

  /**
   * The backend of this thread: the ACP agent it names, else Claude Code. A
   * thread that names an agent this daemon does not know still gets a
   * backend, whose session fails at the start with the agent's name, so the
   * reader reads why rather than a thread that never answers.
   */
  private backendFor(t: Pick<Thread, "provider" | "agent"> | null | undefined): AgentBackend {
    if (t?.provider !== "acp" || !t.agent) return this.backend;
    let b = this.agentBackends.get(t.agent);
    if (!b) {
      b = this.opts.agentBackend ? this.opts.agentBackend(t.agent) : acpBackend(this.db, t.agent);
      this.agentBackends.set(t.agent, b);
    }
    return b;
  }

  /**
   * Refuse a `thread.create` before a worktree exists for a thread that will
   * not be made: an issue another thread holds, or an agent this daemon
   * cannot start.
   */
  private assertCreatable(projectId: string, cmd: { threadId: string; issue?: number; agent?: string; checkIn?: unknown }): void {
    if (cmd.checkIn !== undefined && !isCheckInEvery(cmd.checkIn)) throw new EngineError("bad_interval", checkInEveryError(typeof cmd.checkIn === "number" ? timerLabel(cmd.checkIn) : String(cmd.checkIn)));
    if (cmd.issue !== undefined) this.assertIssueFree(projectId, cmd.issue, cmd.threadId);
    if (cmd.agent !== undefined && !this.opts.agentBackend && !acpAgent(cmd.agent)) throw new EngineError("unsupported", `this machine knows no agent named ${cmd.agent}`);
  }

  /** What the thread left running, without the agent's own process. */
  private leftRunning(threadId: string): ThreadProcess[] {
    const pid = this.sessions.get(threadId)?.pid;
    return findThreadProcesses(threadId, pid ? { exclude: [pid] } : {});
  }

  private assertBackgroundTasks(threadId: string): void {
    const backend = this.backendFor(this.db.getThread(threadId));
    if (!backend.capabilities.backgroundTasks) throw new EngineError("unsupported", `${backend.name} cannot send a tool call to the background`);
  }

  private capsOf(threadId: string): AgentCapabilities {
    return this.backendFor(this.db.getThread(threadId)).capabilities;
  }

  /**
   * Tell each live session of these threads the model it should run now. A
   * session that is not live reads it from `modelFor` when it next starts.
   */
  private async followModels(threadIds: string[]): Promise<void> {
    await Promise.all(threadIds.map(async (id) => {
      const s = this.sessions.get(id);
      const t = s && this.db.getThread(id);
      if (t) await s.setModel(this.sessionModel(t, this.backendFor(t).capabilities));
    }));
  }

  private putThreadAndEmit(t: Thread): number {
    t.updatedAt = new Date().toISOString();
    this.db.putThread(t);
    this.emitThread(t.id, { kind: "thread.updated", thread: t });
    return this.emitUpserted(t);
  }

  private persistItem(rawItem: TimelineItem): number {
    // Before anything is written down or sent: a value the reader gave covey
    // never goes into a transcript, however the session came to say it (#126).
    // The path of a file in the thread's own store is covey's own and keeps
    // the value it had: a project directory named after an account is a path,
    // not a leak, and the store is what the `/file` route serves. A path
    // anywhere else on the machine is nobody's picture, so it stays redacted.
    const item = keepFilePaths(this.redact(rawItem.threadId, rawItem), rawItem, (p) => this.inThreadStore(rawItem.threadId, p));
    const existing = this.db.getItem(item.id);
    const seq = existing ? existing.seq : this.db.nextThreadSeq(item.threadId);
    const groupId = this.chainFor(item, existing);
    const stored = { ...item, seq, createdAt: existing?.createdAt ?? item.createdAt, ...(groupId ? { groupId } : {}) };
    this.db.putItem(stored);
    return this.emitThread(item.threadId, { kind: "item.upserted", item: stored });
  }

  // ---- activity chains (#149) -----------------------------------------------

  /**
   * The chain `item` belongs to, and a query for the chain it just closed.
   *
   * `ChainTracker` decides which chain is which; this adds the one side
   * effect, which is to have a weak model name a chain nothing will join again.
   */
  private chainFor(item: TimelineItem, existing: TimelineItem | null): string | undefined {
    const { groupId, closed } = this.chains.file(item, existing);
    if (closed) void this.nameChain(item.threadId, closed.id, closed.itemIds);
    return groupId;
  }

  /** Close the chain open on a thread and have a weak model name it. */
  private closeChain(threadId: string) {
    const closed = this.chains.close(threadId);
    if (closed) void this.nameChain(threadId, closed.id, closed.itemIds);
  }

  /**
   * Write the sentence a folded chain says.
   *
   * Runs beside the turn, as a title does: until it lands the client paints a
   * sentence it derived from the calls, so a slow or a failed query costs
   * nothing but the improvement. Only the tool calls go to the model — a
   * thought folds away but its text is never read (`activity.ts`).
   */
  private async nameChain(threadId: string, chainId: string, itemIds: string[]) {
    if (this.summarising.has(chainId)) return;
    const items = itemIds.map((id) => this.db.getItem(id)).filter((i): i is TimelineItem => !!i);
    if (items.length < MIN_CHAIN) return;
    const cwd = this.db.getThread(threadId)?.worktreePath;
    if (!cwd) return;
    const abort = new AbortController();
    this.summarising.set(chainId, abort);
    try {
      const summary = await summariseActivity(items, cwd, abort);
      if (!summary) return;
      const head = this.db.getItem(chainId);
      if (!head) return; // the thread was cleared, or the turn was rewound
      head.groupSummary = summary;
      this.persistItem(head);
    } catch {
      /* the client's derived sentence stands */
    } finally {
      this.summarising.delete(chainId);
    }
  }

  /**
   * Write the sentence a small screen shows instead of the reply (#172).
   *
   * Only the *last* thing the agent said in the turn: the ones before it are
   * steps, and a sentence for each would cost a query per message to say what
   * the next message says better. A reply that is still streaming is skipped —
   * summarising half a sentence is worse than the lead the client already has.
   */
  private async nameReply(threadId: string, turnId: string) {
    const key = `reply:${turnId}`;
    if (this.summarising.has(key)) return;
    const thread = this.db.getThread(threadId);
    const cwd = thread?.worktreePath;
    if (!cwd) return;
    const last = this.db.listItems(threadId).items
      .filter((i): i is AssistantMessageItem => i.kind === "assistant" && i.turnId === turnId && !i.streaming)
      .pop();
    if (!last?.text.trim()) return;
    const abort = new AbortController();
    this.summarising.set(key, abort);
    try {
      const summary = await summariseReply(last.text, cwd, abort);
      if (!summary) return;
      // Read the item again: the thread may have been cleared or rewound while
      // the query ran, exactly as `nameChain` guards for.
      const fresh = this.db.getItem(last.id);
      if (!fresh || fresh.kind !== "assistant") return;
      fresh.summary = summary;
      this.persistItem(fresh);
    } catch {
      /* the client's lead sentence stands */
    } finally {
      this.summarising.delete(key);
    }
  }

  private upsertItem(item: TimelineItem, opts?: { streaming?: boolean }) {
    const key = item.id;
    const pending = this.streamTimers.get(key);
    if (opts?.streaming) {
      if (pending) { pending.latest = item; return; }
      const timer = setTimeout(() => {
        const p = this.streamTimers.get(key);
        this.streamTimers.delete(key);
        if (p) this.persistItem(p.latest);
      }, 60);
      this.streamTimers.set(key, { latest: item, timer });
      return;
    }
    if (pending) { clearTimeout(pending.timer); this.streamTimers.delete(key); }
    this.persistItem(item);
  }

  // ---- secrets (#126) -------------------------------------------------------

  /**
   * The environment one thread works in: its project's names and values, with
   * the thread's own written over them. The only reader outside this file is
   * `secrets.env`, which the server answers over loopback alone.
   */
  secretsEnv(threadId: string): Record<string, string> {
    const t = this.db.getThread(threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    return threadEnv(this.db, t.projectId, t.id);
  }

  /** The names in force, and where each comes from. Never a value. */
  secretsList(p: { threadId?: string; projectId?: string; machine?: boolean }): SecretEntry[] {
    if (p.threadId) {
      const t = this.db.getThread(p.threadId);
      if (!t) throw new EngineError("not_found", "thread not found");
      return threadSecretList(this.db, t.projectId, t.id);
    }
    if (p.machine) return this.db.secretRows("machine", "").map((r) => ({ key: r.key, scope: "machine" as const, updatedAt: r.updatedAt }));
    if (p.projectId) {
      if (!this.db.getProject(p.projectId)) throw new EngineError("not_found", "project not found");
      return projectSecretList(this.db, p.projectId);
    }
    throw new EngineError("bad_request", "secrets.list needs a threadId or a projectId");
  }

  /**
   * Store one scope's writes and answer with the names it holds afterwards. A
   * name the rules refuse stops the whole command, before anything is written.
   */
  private writeSecrets(scope: SecretScope, ownerId: string, writes: SecretWrite[], at: string): string[] {
    if (!Array.isArray(writes)) throw new EngineError("bad_request", "secrets must be a list");
    try {
      return applySecretWrites(this.db, scope, ownerId, writes, at);
    } catch (e: any) {
      throw new EngineError("bad_key", String(e?.message ?? e));
    }
  }

  /**
   * `value` with every secret of this thread replaced by `[secret]`.
   *
   * The redactor is built once per thread and kept until that thread's
   * environment moves. A thread with no secret gets `null`, and then this is
   * the identity function — which is every thread on a machine that uses none.
   *
   * The repository's host and path go with it, as strings covey vouches for
   * (`repositoryNames`). `github.com/owner/repo` is on the project row in the
   * clear, so a value that is part of it — an owner who is also an account
   * name somewhere else — is kept where it stands inside it. That is what
   * makes the URL covey writes into its own watch news a link the reader can
   * open, and it takes away the plainest reading of the marker: a redacted
   * owner beside a repository name anybody can look up is a secret told. The
   * remote URL itself is never vouched for; `repositoryNames` says why.
   */
  private redact<T>(threadId: string, value: T): T {
    let r = this.redactors.get(threadId);
    if (r === undefined) {
      const t = this.db.getThread(threadId);
      // A thread the database does not hold yet is not cached: the answer
      // would be "nothing to redact" for ever, and the row lands a moment
      // later with an environment behind it.
      if (!t) return value;
      const p = this.db.getProject(t.projectId);
      r = redactor({ ...threadEnv(this.db, t.projectId, t.id), ...this.tokenEnv() }, repositoryNames(p?.repositoryIdentity, p?.remoteUrl));
      this.redactors.set(threadId, r);
    }
    return r ? redactDeep(value, r) : value;
  }

  /**
   * The machine tokens, as values for the redactor (#319). A token opens a
   * daemon to anyone who holds it, so it is a secret of every thread, and
   * `covey info` or a `cat` of the token file must not write one down. The
   * names have a space in them, which no secret's name may have, so a secret
   * never replaces one of them.
   */
  private tokenEnv(): Record<string, string> {
    const out: Record<string, string> = {};
    (this.opts.machineTokens?.() ?? []).forEach((t, i) => { if (t) out[`covey token ${i}`] = t; });
    return out;
  }

  /** Keep the peer list a client sent. The peers' tokens are values the redactor replaces, so it is built again. */
  private savePeerList(machines: unknown): void {
    const list = Array.isArray(machines) ? (machines as Partial<PeerMachine>[]) : [];
    savePeers(list.filter((m) => typeof m?.url === "string" && typeof m?.name === "string").map((m) => ({ name: m.name!, url: m.url!, ...(m.token ? { token: m.token } : {}), ...(m.machineId ? { machineId: m.machineId } : {}) })));
    this.forgetRedactors();
  }

  /** The tokens moved (a rotation, a new peer list): build every redactor again. */
  forgetRedactors(): void {
    this.redactors.clear();
  }

  /**
   * The environment of these threads has moved, so what covey knew about it
   * has to go: the redactor it cached, and the session that already copied the
   * old values. A session in the middle of a turn keeps what it started with —
   * killing it would throw the turn away — and the thread is told so.
   */
  private refreshSecrets(threadIds: string[]) {
    this.refreshDecisionKey(true);
    for (const id of threadIds) {
      this.redactors.delete(id);
      if (!this.sessions.has(id)) continue;
      if (this.sessionBusy(id)) {
        this.note(id, "info", "The secrets of this thread changed. Its Claude session is running, so it keeps the environment it started with; the new one reaches the next session, and `covey env exec` uses it now.");
        continue;
      }
      this.release(id, "secrets changed", "Released this thread's Claude session so the next turn starts with the secrets you just set.");
    }
  }

  // ---- the covey chat (#247) ------------------------------------------------

  /** The project of the chat that `key` belongs to, or null. The server asks, at `hello`. */
  adminChat(key: unknown): Project | null {
    if (typeof key !== "string" || !key) return null;
    return this.db.listProjects().find((p) => isChatProject(p) && adminKeyMatches(chatKey(this.adminKey, p.id), key)) ?? null;
  }

  /** True when `key` is the admin key of a chat of this daemon. */
  isAdminKey(key: unknown): boolean {
    return this.adminChat(key) !== null;
  }

  /** What the chat in the project `chat` may act on. */
  adminReach(chat: Project): AdminReach {
    const own = chat.chatOf ? this.db.getProject(chat.chatOf) : null;
    const pool = own ? projectPool(own) : null;
    return { level: chatLevel(chat) ?? "project", ...(own ? { projectId: own.id, title: own.title } : {}), ...(pool ? { pool } : {}) };
  }

  /** Delete a project's threads and then its row. */
  private async deleteProject(projectId: string): Promise<number> {
    for (const t of this.db.listThreads().filter((t) => t.projectId === projectId)) await this.apply({ type: "thread.delete", threadId: t.id });
    this.db.deleteProject(projectId);
    return this.emitShell({ kind: "project.removed", projectId });
  }

  /**
   * The covey chat's project and its live thread, made on the first call.
   *
   * `setup` is the first run (#252): a chat made by this call starts with the
   * setup checklist as a note, and with a turn that asks the reader what to
   * set up — but only when Claude Code is ready, because a turn with no
   * login behind it is a red row for a reader who has done nothing wrong. The
   * note then names `!claude /login`, and the turn that login's output makes
   * is where the chat starts. A chat that already exists is left alone: the
   * reader has been here before.
   */
  openChat(o: { setup?: boolean } = {}): Promise<{ projectId: string; threadId: string; setup?: SetupRow[] }> {
    // One at a time: two clients that select the title row together must land
    // in one conversation, and the second would otherwise make a second thread.
    return this.oneChatAtATime(() => this.openChatNow(this.ensureChatProject(), "covey chat", o.setup === true));
  }

  /** The chat about this machine's fleet, or with `projectId` the chat about that project. Made on the first call. */
  openScopedChat(projectId?: string): Promise<{ projectId: string; threadId: string }> {
    return this.oneChatAtATime(() => {
      const p = this.ensureScopedChat(projectId);
      return this.openChatNow(p, projectId ? `${p.title} chat` : `${fleetOf(this.machine.settings.fleet)} fleet chat`, false);
    });
  }

  private oneChatAtATime<T extends { projectId: string; threadId: string }>(open: () => Promise<T>): Promise<T> {
    const run = (this.chatOpening ?? Promise.resolve()).catch(() => {}).then(open);
    this.chatOpening = run;
    return run;
  }

  /** Write the checklist into a new chat, and start its first turn when Claude Code can answer. */
  private async startSetup(threadId: string): Promise<SetupRow[] | undefined> {
    let rows: SetupRow[];
    try { rows = await (this.opts.setupChecklist ?? setupChecklist)(); }
    catch (e) { this.opts.log?.(`setup checklist failed: ${e instanceof Error ? e.message : String(e)}`); return undefined; }
    const now = new Date().toISOString();
    this.persistItem({ id: `note:${randomUUID()}`, threadId, turnId: null, seq: 0, createdAt: now, updatedAt: now, kind: "note", tone: claudeReady(rows) ? "info" : "warning", text: setupNote(rows, this.machine.name) });
    if (claudeReady(rows)) await this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId, turnId: randomUUID(), text: SETUP_TURN, system: true });
    return rows;
  }

  /** The hidden project of the fleet chat, or of the chat about `projectId`. */
  private ensureScopedChat(projectId?: string): Project {
    if (projectId === undefined) return this.ensureChatProject(FLEET_CHAT_LOCAL_ID, "fleet");
    const own = this.db.getProject(projectId);
    if (!own) throw new EngineError("not_found", "project not found");
    if (isChatProject(own)) throw new EngineError("unsupported", "a chat has no chat of its own");
    return this.ensureChatProject(projectChatLocalId(own.id), own.title, own.id);
  }

  /** The machine's hidden project for one chat, made on the first call. */
  private ensureChatProject(localId = COVEY_CHAT_LOCAL_ID, title = "covey", chatOf?: string): Project {
    const held = this.db.listProjects().find((p) => p.kind === "local" && p.localId === localId);
    // The chat went on elsewhere, and somebody opens it here again: this machine holds one from now on.
    if (held?.movedTo) return this.putChatHolder(held, null);
    if (held) return held;
    const root = join(this.projectsDir, "local", localId);
    try {
      mkdirSync(root, { recursive: true });
    } catch (e) {
      throw new EngineError("io", `could not make ${root}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const now = new Date().toISOString();
    const p: Project = { id: randomUUID(), title, workspaceRoot: root, repositoryIdentity: null, kind: "local", localId, ...(chatOf ? { chatOf } : {}), defaultModel: null, createdAt: now, updatedAt: now };
    this.db.putProject(p);
    this.emitShell({ kind: "project.upserted", project: p });
    return p;
  }

  private async openChatNow(p: Project, title: string, setup: boolean): Promise<{ projectId: string; threadId: string; setup?: SetupRow[] }> {
    const live = this.db.listThreads().filter((t) => t.projectId === p.id && !t.archivedAt && !t.movedTo);
    // The newest, should there ever be two: the one the reader spoke to last.
    const held = live.sort((a, b) => (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt))[0];
    if (held) return { projectId: p.id, threadId: held.id };
    const threadId = randomUUID();
    await this.apply({ type: "thread.create", projectId: p.id, threadId, sessionId: randomUUID(), title, origin: { by: "user", client: CHAT_CLIENT } });
    const rows = setup ? await this.startSetup(threadId) : undefined;
    return { projectId: p.id, threadId, ...(rows ? { setup: rows } : {}) };
  }

  /**
   * One command of the admin tier. The server has already checked the key;
   * this checks the command, asks the reader before a delete, and sends it.
   *
   * `caller` is the chat thread that asked — the one the approval goes in.
   * `chat` is the project of the chat whose key the connection showed, and a
   * project chat is held to its own project by it.
   * `signal` ends the wait when the connection goes, so an approval whose
   * `covey admin` was interrupted does not wait on screen for ever.
   */
  async adminCommand(cmd: Command, caller: string, signal?: AbortSignal, chat?: Project): Promise<number> {
    const bad = adminCommandError(String((cmd as { type?: unknown })?.type), cmd);
    if (bad) throw new EngineError("unsupported", bad);
    if (chat && chatLevel(chat) === "project") {
      const own = { id: chat.chatOf ?? "", chat: chat.id, title: this.db.getProject(chat.chatOf ?? "")?.title ?? chat.title };
      const outside = projectReachError(cmd, own, (id) => this.db.getThread(id)?.projectId ?? null);
      if (outside) throw new EngineError("forbidden", outside);
    }
    if (adminIsDestructive(cmd.type)) {
      const summary = describeDestructive(cmd, {
        project: (id) => this.db.getProject(id),
        thread: (id) => this.db.getThread(id),
        threadsOf: (id) => this.db.listThreads().filter((t) => t.projectId === id).length,
        hasChat: (id) => this.db.listProjects().some((p) => p.chatOf === id),
      });
      await this.adminAsk(caller, summary, cmd, signal);
    }
    // What the chat makes is the reader's: they asked the chat for it. But the
    // chat is its supervisor (#310), so a question of the new thread goes to
    // the chat, which asks the reader in its own words. `caller` is the chat's
    // thread, because only the chat holds the admin key. The sidebar does not
    // nest the thread under the chat: the chat project is never painted, and
    // a parent outside the thread's project leaves it a top-level row.
    //
    // And a message the chat sends is the chat's words: `system` is covey's
    // claim alone, and this route takes a raw command off the socket, so the
    // claim is refused here as the `command` route refuses it.
    const sent: Command = cmd.type === "thread.create" ? { ...cmd, origin: { by: "user", client: CHAT_CLIENT, ...(caller ? { parentThreadId: caller } : {}) } }
      : cmd.type === "turn.send" ? { ...cmd, system: undefined } : cmd;
    return this.dispatch({ ...sent, commandId: randomUUID() }, CHAT_CLIENT, "");
  }

  /**
   * Ask the reader, in the covey chat's conversation, before a delete. Resolves
   * when they allow it, and throws `denied` when they do not or nobody answers.
   *
   * `adminCommand` asks here before a delete on this machine. `covey admin
   * --on` asks here before a delete on *another* machine of the fleet, which it
   * then sends there itself: the reader is in this conversation, so this is
   * where the question goes, whichever machine holds the thing. Nothing is run
   * here — the answer is the whole of it.
   */
  async adminAsk(caller: string, summary: string, input: unknown, signal?: AbortSignal, grantMove?: { to: string }, details?: string): Promise<string | undefined> {
    const chat = this.db.getThread(caller);
    const p = chat ? this.db.getProject(chat.projectId) : null;
    if (!chat || !isChatProject(p)) throw new EngineError("forbidden", "a delete asks the reader first, in the covey chat's conversation, and this connection named no covey chat thread");
    if (typeof summary !== "string" || summary.trim() === "") throw new EngineError("bad_body", "admin.ask needs the sentence the approval shows");
    if (!this.readerSpokeLast(chat)) throw new EngineError("unasked", UNASKED);
    const answer = await this.askReader(chat.id, summary, input, signal, typeof details === "string" && details.trim() ? details : undefined);
    if (answer !== "allowed") throw new EngineError("denied", answer === "denied" ? `the reader said no: ${summary}` : `nobody answered: ${summary}`);
    return grantMove ? this.mintMoveToken(chat.id, p!.id, grantMove.to) : undefined;
  }

  /**
   * True when the newest message of the chat's current turn is the reader's
   * own (#331). A prompt is never the first the reader hears of a thing: the
   * chat says in the conversation what waits and asks "is that ok?", ends its
   * turn, and runs the command in the turn the reader's answer starts. A turn
   * that covey started (`covey ask:`, `covey setup:`, a timer, a watch), or
   * that a background task woke, has no such message, so it cannot prompt.
   * A message folded into a running turn carries that turn's id, so a "yes"
   * typed while the chat works counts.
   */
  private readerSpokeLast(chat: Thread): boolean {
    const turnId = chat.latestTurn?.turnId;
    if (!turnId) return false;
    // Asked of the whole turn, not of a window of recent items: a long turn
    // can hold far more than any window, and the reader's yes is still in it.
    const row = this.db.sql.prepare(
      "SELECT json FROM items WHERE thread_id = ? AND json_extract(json,'$.kind') = 'user' AND json_extract(json,'$.turnId') = ? ORDER BY seq DESC LIMIT 1",
    ).get(chat.id, turnId) as { json: string } | undefined;
    const last = row ? (JSON.parse(row.json) as TimelineItem) : null;
    return last?.kind === "user" && last.system !== true;
  }

  /** The reader's yes to a move of the chat, made once for one thread and one target (#270). */
  private mintMoveToken(threadId: string, projectId: string, to: string): string {
    const now = this.now();
    for (const [k, v] of this.moveTokens) if (v.expiresAt < now) this.moveTokens.delete(k);
    const token = randomBytes(32).toString("hex");
    this.moveTokens.set(token, { threadId, projectId, to, expiresAt: now + CHAT_MOVE_TOKEN_MS, used: false });
    return token;
  }

  /**
   * `chat.moveToken`: check the token, and with `remove` use it and delete the
   * chat project it names. Every refusal is by name. A used token stays on the
   * map until it expires, so a second try is told it was used and not that it
   * never existed.
   */
  async moveToken(p: { token: string; to: string; delete?: boolean }): Promise<{ ok: true }> {
    const t = typeof p.token === "string" && p.token ? this.moveTokens.get(p.token) : undefined;
    if (!p.token) throw new EngineError("denied", "a move of the covey chat needs the token the reader's yes made, and none was given");
    if (!t) throw new EngineError("denied", "no such move token: it was never made, or this daemon restarted since. Ask the reader to approve the move again");
    if (t.used) throw new EngineError("denied", "this move token was used already. Ask the reader to approve the move again");
    if (t.expiresAt < this.now()) throw new EngineError("denied", "this move token has expired. Ask the reader to approve the move again");
    if (t.to !== p.to) throw new EngineError("denied", "this move token is for another machine than the one named");
    const thread = this.db.getThread(t.threadId);
    if (!thread || thread.projectId !== t.projectId || !isChatProject(this.db.getProject(t.projectId))) throw new EngineError("not_found", "the covey chat this token is for is no longer here");
    if (p.delete) {
      t.used = true;
      await this.dispatch({ type: "project.delete", projectId: t.projectId, commandId: randomUUID() }, CHAT_CLIENT, "");
    }
    return { ok: true };
  }

  // ---- extensions (#248) ----------------------------------------------------

  /**
   * `extension.approve`. From a connection that names a thread this is the
   * covey chat's, and the reader is asked in its conversation first, as a
   * delete asks. A person's own client names no thread and approves straight
   * away: the machine's own panel is that route. The reader's yes is not
   * something the daemon can verify from a thread's connection, and it does
   * not pretend to: the token already opens a shell here. What the question
   * protects is a change nobody read, and `Extensions.approve` hashes the
   * files itself.
   */
  async extensionApprove(p: { name: string; hash: string; rev: number }, caller: string, signal?: AbortSignal): Promise<ExtensionInfo> {
    if (caller) {
      const info = this.extensions.get(p.name);
      await this.adminAsk(caller, `Approve the extension ${p.name} for ${describeScope(info.scope)}`, { type: "extension.approve", ...p }, signal, undefined, this.extensions.describeApproval(p.name, p.hash, p.rev));
    }
    const info = this.extensions.approve(p.name, p.hash, p.rev, new Date().toISOString());
    this.publishExtensions();
    // A panel that was just approved would wait for the next tick to say anything, up to fifteen seconds of "waiting".
    void this.firePanels();
    return info;
  }

  /**
   * `extension.disable` takes away what an extension runs, so it asks nobody.
   * `extension.enable` gives it back, and the reader is asked first from a
   * thread's connection, as for an approval: the approved hash is the same, but
   * its commands start again.
   */
  extensionDisable(p: { name: string }): ExtensionInfo {
    const info = this.extensions.setEnabled(String(p.name ?? ""), false, new Date().toISOString());
    this.publishExtensions();
    return info;
  }

  async extensionEnable(p: { name: string }, caller: string, signal?: AbortSignal): Promise<ExtensionInfo> {
    const name = String(p.name ?? "");
    if (caller) {
      const info = this.extensions.get(name);
      await this.adminAsk(caller, `Switch the extension ${name} on again for ${describeScope(info.scope)}`, { type: "extension.enable", name }, signal, undefined, `It was approved at hash ${(info.approvedHash ?? "").slice(0, 12)}, and its commands start again`);
    }
    const info = this.extensions.setEnabled(name, true, new Date().toISOString());
    this.publishExtensions();
    void this.firePanels();
    return info;
  }

  /** `extension.remove`: a delete, so a thread's connection asks the reader first. */
  async extensionRemove(p: { name: string; rev: number }, caller: string, signal?: AbortSignal): Promise<void> {
    if (caller) await this.adminAsk(caller, `Delete the extension ${p.name} and its files from this machine`, { type: "extension.remove", ...p }, signal);
    this.extensions.remove(p.name, p.rev);
    this.publishExtensions();
  }

  /** `extension.export`: the files of one set, for another machine. */
  extensionExport(name: string) { return this.extensions.exportBundle(name); }

  /** `extension.put`: the files, scope and rev of another machine. It approves nothing. */
  extensionPut(p: { bundle: ExtensionBundle; rev: number | null; owner?: ExtensionOwner }): ExtensionInfo {
    const info = this.extensions.put(p.bundle, p.rev === null || p.rev === undefined ? null : Number(p.rev), new Date().toISOString(), p.owner);
    this.publishExtensions();
    return info;
  }

  /** `extension.setOwner`: move the machine that runs the sources. A command of the reader; covey never sends it alone. */
  extensionSetOwner(p: { name: string; owner: ExtensionOwner }): ExtensionInfo {
    const info = this.extensions.setOwner(String(p.name ?? ""), p.owner, new Date().toISOString());
    this.publishExtensions();
    return info;
  }

  extensionSave(p: { name: string; scope: unknown; rev: number | null }): ExtensionInfo {
    const info = this.extensions.save(String(p.name ?? ""), readScope(p.scope), p.rev === null || p.rev === undefined ? null : Number(p.rev), new Date().toISOString());
    this.publishExtensions();
    return info;
  }

  /**
   * The approvals the daemon asked itself before it stopped. Nothing waits on
   * them now — `daemonAsks` is memory, and the `covey admin` that asked died
   * with the session — so each one expires rather than offering a reader
   * buttons that answer "request no longer pending".
   */
  private expireDaemonAsks() {
    const rows = this.db.sql.prepare(
      "SELECT json FROM items WHERE json_extract(json,'$.kind') = 'approval' AND json_extract(json,'$.status') = 'pending' AND json_extract(json,'$.toolName') = 'covey admin'",
    ).all() as { json: string }[];
    for (const r of rows) {
      const item = JSON.parse(r.json) as ApprovalItem;
      this.db.putItem({ ...item, status: "expired", updatedAt: new Date().toISOString() });
      this.recountPending(item.threadId);
    }
  }

  /**
   * An answer to an approval the daemon asked itself, or `null` when the
   * command is anything else. A session's own approvals go on to `apply`.
   */
  private answerAsk(cmd: Command): number | null {
    if (cmd.type !== "approval.respond") return null;
    const asked = this.daemonAsks.get(cmd.requestId);
    if (!asked) return null;
    asked.settle(cmd.behavior === "allow" ? "allowed" : "denied");
    return this.db.shellSeq();
  }

  /**
   * Put an approval in a thread's conversation and wait for the reader. It is
   * the item a tool call raises, so every client paints it and answers it with
   * `approval.respond`; the answer comes back here (`daemonAsks`).
   */
  private askReader(threadId: string, summary: string, input: unknown, signal?: AbortSignal, details?: string): Promise<"allowed" | "denied" | "expired"> {
    const t = this.db.getThread(threadId);
    const requestId = randomUUID();
    const now = new Date().toISOString();
    const item: ApprovalItem = {
      id: `req:${requestId}`, threadId, turnId: t?.latestTurn?.state === "running" ? t.latestTurn.turnId : null,
      seq: 0, createdAt: now, updatedAt: now,
      kind: "approval", requestId, toolUseId: null, toolName: "covey admin", input, summary, suggestions: [],
      status: "pending", decidedAt: null, ...(details ? { details } : {}),
    };
    this.upsertItem(item);
    this.recountPending(threadId);
    this.mutateThread(threadId, (x) => { x.status = "waiting"; });
    return new Promise((resolve) => {
      const settle = (status: "allowed" | "denied" | "expired") => {
        if (!this.daemonAsks.delete(requestId)) return;
        const at = new Date().toISOString();
        this.upsertItem({ ...item, status, decidedAt: status === "expired" ? null : at, updatedAt: at });
        this.recountPending(threadId);
        // Back to what the session says, which is running while the tool call
        // that asked is still in flight.
        this.mutateThread(threadId, (x) => { if (x.status === "waiting") x.status = x.latestTurn?.state === "running" ? "running" : "idle"; });
        resolve(status);
      };
      this.daemonAsks.set(requestId, { item, settle });
      if (signal?.aborted) settle("expired");
      signal?.addEventListener("abort", () => settle("expired"), { once: true });
    });
  }

  // ---- commands -------------------------------------------------------------

  /**
   * `client` is the name the calling connection gave at `hello`. The server
   * keeps it for the life of the connection and hands it back here, because it
   * is what says whether a person or a program asked for a thread. It is
   * self-declared and unverifiable — a hint for a reader, never a permission.
   *
   * `caller` is the thread that connection said it runs inside, and the same
   * rules apply to it. A thread or a run it creates becomes a child of that
   * thread, which is how the sidebar puts an agent's work under the thread
   * that asked for it.
   */
  async dispatch(cmd: CommandEnvelope, client = "", caller = ""): Promise<number> {
    const prior = this.db.receipt(cmd.commandId);
    if (prior !== null) return prior;
    const seq = this.answerAsk(cmd) ?? this.machineSecrets(cmd) ?? await this.apply(cmd, client, caller);
    this.db.putReceipt(cmd.commandId, seq);
    return seq;
  }

  /**
   * `machine.setSecrets` (#248). A machine secret is an extension's: it
   * touches no thread, so there is no redactor to rebuild and no session to
   * release, because no session ever holds one. Not in `apply`, which is a
   * switch that only grows.
   */
  private machineSecrets(cmd: Command): number | null {
    if (cmd.type !== "machine.setSecrets") return null;
    this.writeSecrets("machine", "", cmd.secrets, new Date().toISOString());
    this.publishExtensions(false);
    this.refreshDecisionKey();
    return this.emitShell({ kind: "machine.updated", machine: this.machine });
  }

  private async apply(cmd: Command, client = "", caller = ""): Promise<number> {
    const now = new Date().toISOString();
    // Any command about a thread is use of that thread, so the idle clock for
    // its session starts again here — before the command runs, because some of
    // them (`session.stop`, `thread.delete`) end the session instead.
    const about = (cmd as { threadId?: string }).threadId;
    if (about) this.touch(about);
    switch (cmd.type) {
      case "machine.settings": {
        // The listeners move first, because a bind that cannot be bound must
        // not be written down: the next start would fail on it too.
        const liveBind = this.machine.settings.bind;
        const rebind = typeof cmd.bind === "string" && cmd.bind.trim() !== "" && cmd.bind !== liveBind ? cmd.bind.trim() : undefined;
        if (rebind) {
          if (!this.opts.rebind) throw new EngineError("unsupported", "this daemon cannot change where it listens");
          await this.opts.rebind(rebind);
          this.opts.log?.(`listening on ${rebind} from now on (was ${liveBind ?? "unknown"})`);
        }
        // Mutated in place: `machine` is the same object the server hands to
        // every `hello`, so a client connecting next sees the new defaults.
        this.machine.settings = saveMachineSettings({
          ...(rebind ? { bind: rebind } : {}),
          ...(cmd.defaultModel !== undefined ? { defaultModel: cmd.defaultModel } : {}),
          ...(cmd.defaultPermissionMode !== undefined ? { defaultPermissionMode: cmd.defaultPermissionMode } : {}),
          ...(cmd.defaultStreaming !== undefined ? { defaultStreaming: cmd.defaultStreaming } : {}),
          ...(cmd.sessionIdleMinutes !== undefined ? { sessionIdleMinutes: clampSetting(cmd.sessionIdleMinutes, 0) } : {}),
          ...(cmd.maxLiveSessions !== undefined ? { maxLiveSessions: clampSetting(cmd.maxLiveSessions, 1) } : {}),
          ...(cmd.webEnabled !== undefined ? { webEnabled: cmd.webEnabled === true ? true : null } : {}),
          ...onByDefault("archiveOnMerge", cmd.archiveOnMerge),
          ...onByDefault("keepCopies", cmd.keepCopies),
          ...(cmd.decisions !== undefined ? { decisions: cmd.decisions === null ? null : mergeDecisions(this.machine.settings.decisions, cmd.decisions) } : {}),
          // The default fleet is where a machine that names none sits, so the
          // default name and `null` write the same thing: nothing.
          ...(cmd.fleet !== undefined ? { fleet: fleetSetting(cmd.fleet) } : {}),
        });
        // The file may say a bind this daemon was not started with (`--bind`
        // wins at start and is never written). What the machine reports is
        // where it listens, not what the file says.
        this.machine.settings.bind = rebind ?? liveBind;
        if (cmd.defaultModel !== undefined) await this.followModels(this.db.listThreads().map((t) => t.id));
        // A lower limit applies to the sessions already live, not only to the
        // next one: the user asked for less memory now.
        this.afterSettings();
        return this.emitShell({ kind: "machine.updated", machine: this.machine });
      }
      // `machine.fleet` is the name this command had before fleets took the
      // word; a covey older than fleets still sends it.
      case "machine.fleet":
      case "machine.peers": {
        // Not broadcast: the list is for the page this daemon serves, and it
        // is not part of `MachineInfo`. A client that wants it asks
        // `machine.access`.
        this.savePeerList(cmd.machines);
        return this.db.shellSeq();
      }
      case "project.create": {
        // A project with no repository: one directory, named by the reader,
        // that every thread of the project works in. There is nothing to
        // clone, nothing to branch and nothing to open a pull request
        // against, so this branch shares none of the clone's steps below.
        if ("local" in cmd) {
          const bad = localProjectError(cmd.local);
          if (bad) throw new EngineError("bad_name", bad);
          const localId = localProjectId(cmd.local);
          // One local project of a name per machine, as one clone of a
          // repository per base. The reader adding a machine to the pool
          // sends the same name, and a machine that already holds it says so.
          const dup = this.db.listProjects().find((q) => q.kind === "local" && q.localId === localId);
          if (dup) throw new EngineError("exists", `this machine already has the local project ${dup.title}${andWhere(dup)}`);
          const root = join(this.projectsDir, "local", localId);
          try {
            mkdirSync(root, { recursive: true });
          } catch (e: any) {
            throw new EngineError("io", `could not make ${root}: ${e?.message ?? e}`);
          }
          const made: Project = {
            id: randomUUID(), title: cmd.title?.trim() || cmd.local.trim(), workspaceRoot: root,
            repositoryIdentity: null, kind: "local", localId,
            defaultModel: null, createdAt: now, updatedAt: now,
          };
          this.db.putProject(made);
          return this.emitShell({ kind: "project.upserted", project: made });
        }
        const url = cmd.url.trim();
        if (!url) throw new EngineError("bad_url", "a repository URL is needed");
        const baseBranch = cmd.baseBranch?.trim() || undefined;
        if (baseBranch !== undefined && !(await isBranchName(baseBranch))) throw new EngineError("no_branch", `${baseBranch} is not a branch name`);
        const identity = normaliseRemote(url);
        // One clone per repository and base branch. Two projects of one
        // repository that work from different branches are two projects: each
        // branches its worktrees from its own base and targets it with every
        // pull request, so the reader must be able to tell them apart. They
        // share one bare clone on disk, which `cloneOnce` makes once.
        //
        // A `checkout` row of the same repository from before projects were
        // clones does not count: the clone goes in beside it, the sidebar
        // shows the two as one project, and new threads prefer the clone. The
        // old row keeps its threads until the reader removes it.
        const samePool = (p: Project) => p.repositoryIdentity === identity && p.kind === "clone" && (p.baseBranch ?? null) === (baseBranch ?? null);
        const dup = this.db.listProjects().find(samePool);
        if (dup) throw new EngineError("exists", `this machine already has ${dup.title} for ${identity}${dup.baseBranch ? ` on ${dup.baseBranch}` : ""}${andWhere(dup)}`);
        const root = join(this.projectsDir, projectSlug(identity), "repo.git");
        const cloned = await this.cloneOnce(url, root);
        // The repository is named, not the URL: the URL that failed is in the
        // reason, once per way this machine tried to reach it.
        if ("error" in cloned) throw new EngineError("git", `could not clone ${identity}: ${cloned.error}`);
        // The clone fetched every branch, so the base is checked here, once,
        // and a project that would have nothing to branch from is never made.
        if (baseBranch !== undefined && !(await remoteHasBranch(root, baseBranch))) throw new EngineError("no_branch", `${identity} has no branch ${baseBranch}`);
        // Two creates for one repository and base may have waited on the same
        // clone. A create for another base of it is not a race: it is the
        // second project, and it goes in.
        const raced = this.db.listProjects().find(samePool);
        if (raced) return this.db.shellSeq();
        const p: Project = {
          id: randomUUID(), title: cmd.title ?? basename(identity), workspaceRoot: root,
          // The URL that answered on this machine, which may not be the one
          // the client sent: every later fetch and push takes the same route.
          repositoryIdentity: identity, kind: "clone", remoteUrl: cloned.url,
          ...(baseBranch !== undefined ? { baseBranch } : {}),
          defaultModel: null, createdAt: now, updatedAt: now,
        };
        this.db.putProject(p);
        return this.emitShell({ kind: "project.upserted", project: p });
      }
      case "project.update": return this.updateProject(cmd, now);
      case "project.archive": {
        const p = this.db.getProject(cmd.projectId);
        if (!p) throw new EngineError("not_found", "project not found");
        // A fold and nothing else. The threads keep their worktrees, a session
        // that runs goes on running, and a watch goes on watching: covey must
        // never make the reader choose between a tidy sidebar and work it is
        // in the middle of.
        // The stamp is when the reader put it away, so archiving a project
        // that is already archived moves nothing — a client that sends the
        // whole pool must not reorder the archive under a reader.
        if (cmd.archived) p.archivedAt ??= now; else delete p.archivedAt;
        p.updatedAt = now;
        this.db.putProject(p);
        return this.emitShell({ kind: "project.upserted", project: p });
      }
      case "project.setSecrets": {
        const p = this.db.getProject(cmd.projectId);
        if (!p) throw new EngineError("not_found", "project not found");
        p.secretKeys = this.writeSecrets("project", p.id, cmd.secrets, now);
        p.updatedAt = now;
        this.db.putProject(p);
        // Every thread of the project reads these, so every one of them has a
        // redactor to rebuild and perhaps a session to release.
        this.refreshSecrets(this.db.listThreads().filter((t) => t.projectId === p.id).map((t) => t.id));
        return this.emitShell({ kind: "project.upserted", project: p });
      }
      case "project.makeGit": {
        const p = this.db.getProject(cmd.projectId);
        if (!p) throw new EngineError("not_found", "project not found");
        if (p.kind !== "local") throw new EngineError("unsupported", `${p.title} is already a repository project`);
        const url = cmd.url.trim();
        if (!url) throw new EngineError("bad_url", "a repository URL is needed");
        const identity = normaliseRemote(url);
        // The project is about to become a clone of this repository on this
        // base, and one of those is all a machine may hold.
        const dup = this.db.listProjects().find((q) => q.id !== p.id && q.repositoryIdentity === identity && q.kind === "clone" && q.baseBranch === undefined);
        if (dup) throw new EngineError("exists", `this machine already has ${dup.title} for ${identity}`);
        // What is on the remote decides what this machine may do, and the two
        // answers are the two halves of an upgrade: the machine that pushes
        // needs an empty repository, and every other machine of the pool
        // needs the branch the first one pushed.
        // In the home directory, where `repos.branches` reads a remote too:
        // the projects directory may not exist yet on a fresh machine, and a
        // `git` whose cwd is not there fails before it reaches the network.
        const remote = await listRemoteBranches(url, GH_CWD, await cloneUrlsFor(url));
        if (remote.error) throw new EngineError("git", `could not read ${identity}: ${remote.error}`);
        if (cmd.push === false) {
          if (remote.branches.length === 0) throw new EngineError("no_branch", `${identity} has no commits yet; upgrade the machine whose files should become the repository first`);
        } else {
          // Reconciling the reader's directory with a history somebody else
          // wrote is not a thing covey may decide for them. Refuse before
          // anything is written, and name the one thing that fixes it.
          if (remote.branches.length > 0) throw new EngineError("exists", `${identity} already has commits; a local project can only be upgraded into an empty repository`);
          const published = await publishDirectory(p.workspaceRoot, url, `The files of ${p.title}, from covey's local project`);
          // The commit stays in the directory, so a second attempt with
          // another URL starts from it rather than from nothing.
          if ("error" in published) throw new EngineError("git", `could not push ${p.workspaceRoot} to ${identity}: ${published.error}`);
        }
        const root = join(this.projectsDir, projectSlug(identity), "repo.git");
        const cloned = await this.cloneOnce(url, root);
        if ("error" in cloned) throw new EngineError("git", `could not clone ${identity}: ${cloned.error}`);
        // The directory the project worked in until now. It stays on disk,
        // as `project.delete` leaves a clone, and every thread's note names
        // it: it holds whatever `.gitignore` kept out of the first commit.
        const was = p.workspaceRoot;
        p.kind = "clone";
        p.repositoryIdentity = identity;
        p.remoteUrl = cloned.url;
        p.workspaceRoot = root;
        delete p.localId;
        p.updatedAt = now;
        this.db.putProject(p);
        // The project has a repository now, and so a name `redact` vouches
        // for. A redactor built before this holds none and would strike the
        // owner out of the first pull request URL covey writes.
        for (const t of this.db.listThreads()) if (t.projectId === p.id) this.redactors.delete(t.id);
        await this.moveThreadsIntoWorktrees(p, was, cmd.push === false);
        return this.emitShell({ kind: "project.upserted", project: p });
      }
      case "project.delete": {
        // The chat about a project goes with it: nothing would paint it after.
        for (const c of this.db.listProjects().filter((p) => p.chatOf === cmd.projectId)) await this.deleteProject(c.id);
        return this.deleteProject(cmd.projectId);
      }
      case "thread.create": {
        const p = this.db.getProject(cmd.projectId);
        if (!p) throw new EngineError("not_found", "project not found");
        if (this.db.getThread(cmd.threadId)) return this.db.shellSeq();
        // A taken issue is refused here, before a worktree exists for a thread
        // that will not be made.
        this.assertCreatable(p.id, cmd);
        // Every thread in a repository gets its own worktree, branched from the
        // remote's default branch after a fetch. There is no other place to
        // work: a clone is bare, and parallel threads in one checkout change
        // the same files. A `checkout` project that is not a repository is
        // the one exception, and the thread works in the directory itself.
        const tree = await this.newWorktree(p, cmd.threadId.slice(0, 8), null);
        const { worktreePath, branch, cleanStart } = tree;
        const machineMode = this.machine.settings.defaultPermissionMode;
        // The command's parent wins over the connection's, and both are checked
        // against this database: a link to a thread nobody can paint loses the
        // child, and `run.create` has never taken one on trust either.
        const origin = threadOrigin(cmd.origin, client, this.knownThread(cmd.origin?.parentThreadId ?? caller, cmd.threadId), this.knownPeerParent(cmd.origin?.remoteParent));
        const t: Thread = {
          id: cmd.threadId, projectId: p.id, title: cmd.title ?? "New thread", ...createdTitle(cmd.title), ...providerOf(cmd.agent),
          ...(origin ? { origin } : {}),
          ...(origin?.parentThreadId || origin?.remoteParent ? { checkIn: newCheckIn(this.now(), cmd.checkIn) } : {}),
          // The thread's own choice and nothing else: the project's and the
          // machine's are read when the session starts (`modelFor`), so a
          // default changed later still reaches this thread.
          sessionId: cmd.sessionId, model: cmd.model ?? null,
          // The command wins, then the machine's default; only when neither has
          // an opinion do we honour the user's own settings default.
          permissionMode: cmd.permissionMode ?? machineMode ?? resolveDefaultPermissionMode(worktreePath ?? p.workspaceRoot),
          permissionModeExplicit: cmd.permissionMode !== undefined || machineMode !== null,
          streaming: cmd.streaming ?? this.machine.settings.defaultStreaming ?? false,
          branch, worktreePath, status: "idle", lastError: null, pendingApprovals: 0, queuedTurns: 0, latestTurn: null,
          lastMessageAt: null, archivedAt: null, pinnedAt: null, movedTo: null, createdAt: now, updatedAt: now,
        };
        this.db.putThread(t);
        if (cleanStart) this.note(t.id, ...cleanStartNote(cleanStart));
        if (cmd.issue !== undefined) await this.takeIssue(t, cmd.issue, p, cmd.title === undefined);
        return this.emitUpserted(this.db.getThread(t.id) ?? t);
      }
      case "thread.rename": return this.mutateThread(cmd.threadId, (t) => { t.title = cmd.title; t.titleAuto = false; t.titleSource = "user"; });
      case "thread.clear": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) throw new EngineError("not_found", "thread not found");
        if (t.movedTo) throw new EngineError("moved", "thread has been moved to another machine");
        // The same two guards `turn.revert` keeps, for the same reason: the
        // rows this removes are the ones a running turn is still writing.
        if (this.heldOrRunning(t)) throw new EngineError("busy", this.holds.has(t.id) ? HELD_REFUSAL : "interrupt the running turn first");
        if ((this.queues.get(t.id)?.length ?? 0) > 0) throw new EngineError("busy", "cancel queued messages first");
        return this.clearThread(t);
      }
      case "thread.takeIssue": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) throw new EngineError("not_found", "thread not found");
        const p = this.db.getProject(t.projectId);
        if (!p) throw new EngineError("not_found", "project not found");
        await this.takeIssue(t, cmd.issue, p);
        return this.putThreadAndEmit(this.db.getThread(t.id) ?? t);
      }
      case "thread.watch": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) throw new EngineError("not_found", "thread not found");
        if (t.movedTo) throw new EngineError("moved", "thread has been moved to another machine");
        if (cmd.number === null) {
          if (t.watch?.state === "watching") this.endWatch(t, "dropped", "The watch was stopped by request.");
          return this.putThreadAndEmit(t);
        }
        const p = this.db.getProject(t.projectId);
        if (!p) throw new EngineError("not_found", "project not found");
        const host = this.forgeFor(p, { cwd: t.worktreePath ?? p.workspaceRoot });
        const facts = await host.pullRequestByNumber(cmd.number);
        if (!facts) throw new EngineError("not_found", `pull request #${cmd.number} was not found; ${this.forgeKindOf(p) === "github" ? "gh may be logged out, or " : ""}the number may be wrong`);
        t.pullRequest = { number: facts.number, url: facts.url, branch: facts.headRefName, base: facts.baseRefName, openedAt: now };
        this.startWatch(t, facts.number, { maxRounds: cmd.maxRounds, merge: cmd.merge, mergeMethod: cmd.mergeMethod });
        return this.putThreadAndEmit(t);
      }
      case "thread.timer": return this.setTimer(cmd);
      case "thread.checkIn": return this.setCheckIn(cmd, caller);
      case "thread.setMerge": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) throw new EngineError("not_found", "thread not found");
        if (!t.watch || t.watch.state !== "watching") throw new EngineError("no_watch", "this thread has no pull request under watch");
        if (cmd.merge !== "auto" && cmd.merge !== "manual") throw new EngineError("bad_policy", `${cmd.merge} is not a merge policy; use auto or manual`);
        t.watch = { ...t.watch, merge: cmd.merge, mergeMethod: mergeMethodOf(cmd.mergeMethod, t.watch.mergeMethod) };
        this.note(t.id, "info", cmd.merge === "auto"
          ? `Merge policy set to auto: covey merges pull request #${t.watch.number} (${t.watch.mergeMethod}) once the checks pass against the current base and no review asks for changes.`
          : `Merge policy set to manual: a person merges pull request #${t.watch.number}.`);
        return this.putThreadAndEmit(t);
      }
      case "thread.archive": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) throw new EngineError("not_found", "thread not found");
        // Archiving is "I am done here", so the thread hands its worktree back
        // rather than leaving a checkout behind for every thread ever finished.
        // The branch keeps the commits, and the next turn (writing to a thread
        // un-archives it) puts the worktree back at the same path.
        if (cmd.archived) {
          if (this.heldOrRunning(t)) throw new EngineError("busy", this.holds.has(t.id) ? HELD_REFUSAL : "interrupt the running turn before archiving");
          // The list is read before the session stops, because Claude Code
          // ends its own background tasks as it exits, and a server that went
          // that way must still be named to the agent that started it.
          const procs = this.leftRunning(t.id);
          this.dropSession(t.id);
          await this.stopThreadProcesses(t.id, procs);
          await this.releaseWorktree(t);
          // A watch on an archived thread would wake it with a turn, and
          // "I am done here" says otherwise. The record stays for the reader.
          const fresh = this.db.getThread(t.id);
          if (fresh?.watch?.state === "watching") { this.endWatch(fresh, "dropped", "The thread was archived, so the watch stopped."); this.db.putThread(fresh); }
          // A timer would wake an archived thread with a turn, and the record
          // is of no use to a reader who has put the row away. It goes rather
          // than waits: a thread brought back a day later must not meet a
          // timer that came due while it was gone.
          if (fresh?.timer) { fresh.timer = null; this.note(fresh.id, "info", timerNote(null)); this.db.putThread(fresh); }
          // A wait on the usage limit goes with it, and for the timer's
          // reason: the turn it would send is work on a row the reader has put
          // away, and a thread brought back next week must not meet a turn
          // that was queued before it went.
          if (fresh?.usageLimit) { fresh.usageLimit = null; this.db.putThread(fresh); }
          // A review thread archived before it decided leaves the author
          // waiting on a verdict that is never coming, so the author is told.
          // One that signed off is already recorded, and `dropReviewer` leaves
          // it alone: covey archives a reviewer itself the moment it signs off.
          if (fresh?.reviewOf) void this.dropReviewer(fresh, "somebody archived the review thread before it decided");
          // A reviewer of a thread that is done is done too: its session and
          // its worktree would otherwise outlive the work they were for. The
          // record is marked first, so the reviewer's own archive raises no
          // "ended with no verdict" turn on a thread the reader just put away.
          await this.windUpReviewers(fresh, "the thread that wrote the change was archived", true);
        }
        return this.setArchived(t, cmd.archived, now);
      }
      case "thread.pin": return this.mutateThread(cmd.threadId, (t) => { t.pinnedAt = cmd.pinned ? now : null; });
      case "thread.delete": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) return this.db.shellSeq();
        const procs = this.leftRunning(t.id);
        this.dropSession(t.id);
        // Nobody is left to tell, so the processes stop with no note.
        await stopProcesses(procs);
        this.closeTerminalsOf([t.id]);
        this.queues.delete(t.id); this.forgetHandledNotes(t.id);
        this.forgetAuthFailure(t.id); this.seenThreads.delete(t.id);
        // Told before the row goes: `dropReviewer` reads this thread to find the
        // author, and a thread already deleted names nobody.
        if (t.reviewOf) await this.dropReviewer(t, "somebody deleted the review thread before it decided");
        // The record goes with the row, so there is nothing to mark: the
        // reviewers are archived, which hands back their worktrees.
        await this.windUpReviewers(t, "the thread that wrote the change was deleted", false);
        const proj = this.db.getProject(t.projectId);
        if (proj) void deleteCheckpointRefs(this.gitCwd(t, proj), t.id);
        // The worktree goes with the thread; the branch stays, as it does on
        // archive. A worktree with unsaved work is kept, and nobody is told,
        // because the transcript that would carry the note is deleted below.
        // The thread's dropped files live in its worktree, so they usually go
        // with it; a thread that works in the project directory keeps its own.
        if (proj) removeThreadFiles(t.worktreePath ?? proj.workspaceRoot, t.id);
        if (proj && t.worktreePath && existsSync(t.worktreePath)) await removeWorktree(proj.workspaceRoot, t.worktreePath);
        rmSync(attachmentsDir(t.id), { recursive: true, force: true });
        this.db.deleteThread(t.id);
        this.db.deleteTranscript(t.id, t.sessionId);
        this.redactors.delete(t.id);
        return this.emitShell({ kind: "thread.removed", threadId: t.id });
      }
      case "thread.setPermissionMode": {
        await this.sessions.get(cmd.threadId)?.setPermissionMode(cmd.mode);
        return this.mutateThread(cmd.threadId, (t) => { t.permissionMode = cmd.mode; t.permissionModeExplicit = true; });
      }
      case "thread.setModel": {
        const seq = this.mutateThread(cmd.threadId, (t) => { t.model = cmd.model; });
        await this.followModels([cmd.threadId]);
        return seq;
      }
      case "model.apply": {
        // `null` clears the scope's own choice, so the next wider one decides.
        if (cmd.model !== null && (typeof cmd.model !== "string" || !cmd.model.trim())) throw new EngineError("bad_model", "name a model to apply, or null to clear the choice");
        const model = cmd.model === null ? null : cmd.model.trim();
        // Everything inside the scope takes the new model: the scope's own
        // default changes, and every narrower choice inside it goes, so a
        // thread pinned last week does not quietly keep its old model.
        const threads = this.db.listThreads();
        if (cmd.scope === "project") {
          const p = this.db.getProject(cmd.projectId);
          if (!p) throw new EngineError("not_found", "project not found");
          p.defaultModel = model;
          p.updatedAt = new Date().toISOString();
          this.db.putProject(p);
          this.emitShell({ kind: "project.upserted", project: p });
        } else if (cmd.scope === "machine") {
          this.machine.settings = { ...saveMachineSettings({ defaultModel: model }), bind: this.machine.settings.bind };
          for (const p of this.db.listProjects()) {
            if (!p.defaultModel) continue;
            p.defaultModel = null;
            p.updatedAt = new Date().toISOString();
            this.db.putProject(p);
            this.emitShell({ kind: "project.upserted", project: p });
          }
          this.emitShell({ kind: "machine.updated", machine: this.machine });
        } else throw new EngineError("bad_scope", "a model applies to a project or to a machine");
        const inside = threads.filter((t) => cmd.scope === "machine" || t.projectId === cmd.projectId);
        for (const t of inside) if (t.model && this.backendFor(t).capabilities.models) { t.model = null; this.putThreadAndEmit(t); }
        await this.followModels(inside.map((t) => t.id));
        return this.db.shellSeq();
      }
      case "thread.setStreaming": {
        // No restart, and no wait for the turn to end: the session already
        // receives the partial messages and only decides whether to pass them
        // on, so the next token of the turn in flight goes the new way.
        this.sessions.get(cmd.threadId)?.setStreaming(cmd.streaming);
        return this.mutateThread(cmd.threadId, (t) => { t.streaming = cmd.streaming; });
      }
      case "thread.setSecrets": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) throw new EngineError("not_found", "thread not found");
        const keys = this.writeSecrets("thread", t.id, cmd.secrets, now);
        // The note this may write belongs after the thread's own names have
        // changed, so `refreshSecrets` runs once the record is stored.
        const seq = this.mutateThread(t.id, (x) => { x.secretKeys = keys; });
        this.refreshSecrets([t.id]);
        return seq;
      }
      case "turn.send": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) throw new EngineError("not_found", "thread not found");
        if (t.movedTo) throw new EngineError("moved", "thread has been moved to another machine");
        // Writing to an archived thread is how you un-archive it: the sidebar's
        // archived folder is "threads I am done with", and this says otherwise.
        if (t.archivedAt) { t.archivedAt = null; this.putThreadAndEmit(t); }
        // The same words about an archive that is still waiting for a turn to
        // end: somebody has more for this thread, so the merge no longer puts
        // it away. A turn covey raised itself says nothing about that.
        if (!cmd.system) this.archivePending.delete(t.id);
        const running = t.latestTurn?.state === "running" || this.holds.has(t.id);
        if (t.checkIn && !cmd.system && !caller && isUserClient(client)) this.turnBy.set(cmd.turnId, "reader");
        // Write any inline bytes to disk and strip them, so the persisted item
        // (and every snapshot that replays it) stays small.
        let attachments: Attachment[];
        try {
          attachments = materialiseAttachments(this.threadCwd(t), t.id, cmd.attachments ?? []);
        } catch (e: any) {
          throw new EngineError("attachment", e?.message ?? String(e));
        }
        // A message typed while the agent works goes *into* that turn rather
        // than behind it: the CLI folds queued input in at the next tool
        // boundary, so a correction lands in seconds instead of after however
        // long the turn has left to run. That only works while the session it
        // belongs to is the one actually in flight; anything else still queues.
        const live = this.sessions.get(t.id);
        const fold = running && !!live?.running && live.activeTurnId === t.latestTurn!.turnId;
        const userItem: TimelineItem = {
          id: `u:${cmd.turnId}`, threadId: t.id,
          // A folded message is part of the turn that reads it — one turn, one
          // checkpoint, one diff — so it carries that turn's id, not its own.
          turnId: fold ? t.latestTurn!.turnId : cmd.turnId,
          seq: 0, createdAt: now, updatedAt: now,
          kind: "user", text: cmd.text, attachments,
          ...(cmd.system ? { system: true } : {}),
          ...(fold ? { folded: true } : running ? { queued: true } : {}),
        };
        this.persistItem(userItem);
        if (fold) {
          live!.foldIntoTurn(cmd.text, attachments);
          return this.foldedInto(t.id, cmd.turnId, now);
        }
        if (running) {
          const q = this.queues.get(t.id) ?? [];
          q.push({ turnId: cmd.turnId, text: cmd.text, attachments });
          this.queues.set(t.id, q);
          return this.mutateThread(t.id, (x) => { x.queuedTurns = q.length; });
        }
        return this.startTurn(t.id, cmd.turnId, cmd.text, attachments);
      }
      case "turn.revert": {
        const t = this.db.getThread(cmd.threadId);
        if (!t) throw new EngineError("not_found", "thread not found");
        if (t.latestTurn?.state === "running") throw new EngineError("busy", "interrupt the running turn first");
        if ((this.queues.get(t.id)?.length ?? 0) > 0) throw new EngineError("busy", "cancel queued messages first");
        const cp = this.db.getCheckpoint(t.id, cmd.turnId);
        if (!cp) throw new EngineError("not_found", "no checkpoint for that turn");
        const userItem = this.db.getItem(`u:${cmd.turnId}`);
        if (!userItem) throw new EngineError("not_found", "turn's user message not found");
        // 1. files
        let touched: string[] | null = null;
        if (cp.beforeTree) {
          touched = await restoreTree(cp.cwd, cp.beforeTree);
          if (touched === null) throw new EngineError("git", "could not restore working tree");
        }
        // 2. conversation: drop the live process and truncate the transcript
        this.dropSession(t.id);
        let dropped = 0;
        if (cp.userMessageUuid) dropped = this.db.truncateTranscriptAt(t.id, t.sessionId, cp.userMessageUuid);
        else {
          // turn never completed (interrupted/error): fall back to the timestamp of the user item
          dropped = this.truncateTranscriptByTime(t.id, t.sessionId, userItem.createdAt);
        }
        // If nothing conversational is left, the thread starts over with a
        // fresh session id: resuming an empty transcript is an error in the CLI.
        let freshSession: string | null = null;
        if (!this.db.transcriptHasMessages(t.id, t.sessionId)) {
          this.db.deleteTranscript(t.id, t.sessionId);
          freshSession = randomUUID();
        }
        // 3. timeline + later checkpoints
        const removed = this.db.deleteItemsFrom(t.id, userItem.seq);
        for (const id of removed) this.emitThread(t.id, { kind: "item.removed", itemId: id });
        for (const later of this.db.checkpointsAfter(t.id, cp.at)) this.db.deleteCheckpoint(t.id, later.turnId);
        const summary = `Reverted to before "${fallbackTitle((userItem as any).text)}"` +
          (touched ? ` · ${touched.length} file${touched.length === 1 ? "" : "s"} restored` : " · no git snapshot, files untouched") +
          ` · ${dropped} transcript entries dropped`;
        this.persistItem({ id: `note:${randomUUID()}`, threadId: t.id, turnId: null, seq: 0, createdAt: now, updatedAt: now, kind: "note", tone: "warning", text: summary });
        return this.mutateThread(t.id, (x) => { x.latestTurn = null; x.status = "idle"; x.lastError = null; x.pendingApprovals = 0; delete x.routedAsks; if (freshSession) x.sessionId = freshSession; });
      }
      case "turn.cancelQueued": {
        const q = this.queues.get(cmd.threadId) ?? [];
        const idx = q.findIndex((x) => x.turnId === cmd.turnId);
        if (idx < 0) throw new EngineError("not_found", "turn is not queued");
        q.splice(idx, 1);
        this.db.deleteItem(`u:${cmd.turnId}`);
        this.emitThread(cmd.threadId, { kind: "item.removed", itemId: `u:${cmd.turnId}` });
        return this.mutateThread(cmd.threadId, (x) => { x.queuedTurns = q.length; });
      }
      case "turn.background": {
        this.assertBackgroundTasks(cmd.threadId);
        const s = this.sessions.get(cmd.threadId);
        if (!s?.running) throw new EngineError("no_session", "nothing is running on this thread");
        let moved: boolean;
        try {
          moved = await s.backgroundTasks(cmd.toolUseId);
        } catch (e: any) {
          // The CLI refuses when background tasks are switched off for the
          // session (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).
          throw new EngineError("unsupported", e?.message ?? String(e));
        }
        if (!moved) throw new EngineError("not_found", "that tool call is not running");
        return this.db.shellSeq();
      }
      case "turn.interrupt": {
        const t0 = this.db.getThread(cmd.threadId);
        const wasRunning = t0?.latestTurn?.state === "running" ? t0.latestTurn.turnId : null;
        await this.sessions.get(cmd.threadId)?.interrupt();
        const seq = this.mutateThread(cmd.threadId, (t) => {
          if (t.latestTurn?.state === "running") { t.latestTurn.state = "interrupted"; t.latestTurn.completedAt = now; }
          t.status = "interrupted";
        });
        if (wasRunning) void this.finishTurn(cmd.threadId, wasRunning);
        return seq;
      }
      case "approval.respond":
      case "question.respond": {
        const s = this.sessions.get(cmd.threadId);
        if (!s) throw new EngineError("no_session", "no live session for thread");
        const done = this.pendingFor(s, cmd.threadId, cmd.requestId, caller);
        const answered = cmd.type === "approval.respond"
          ? s.answer(cmd.requestId, { behavior: cmd.behavior, updatedPermissions: cmd.updatedPermissions, message: cmd.message })
          : s.answer(cmd.requestId, { behavior: "allow", answer: cmd.answer, answers: cmd.answers });
        if (!answered) throw new EngineError("not_found", "request no longer pending"); done();
        return this.db.shellSeq();
      }
      case "session.stop": {
        this.dropSession(cmd.threadId);
        return this.mutateThread(cmd.threadId, (t) => { t.status = "idle"; });
      }
      // ---- runs -------------------------------------------------------------
      // The run record lives here because a run outlives the client that
      // started it. The client stays the party that dispatches: only it holds
      // a connection to every machine the members run on.
      case "run.create": {
        const existing = this.db.getRun(cmd.run.runId);
        // A retried create must not throw away a run that has been dispatched.
        if (existing) return this.emitShell({ kind: "run.upserted", run: existing });
        for (const m of cmd.run.members) this.assertRunnable(m.projectId);
        // The run's parent, by the same rule a thread's parent follows: the
        // command wins, then the thread the connection speaks for.
        const parent = this.knownThread(cmd.run.parentThreadId ?? caller);
        const run: Run = {
          id: cmd.run.runId,
          machineId: this.machine.machineId,
          name: cmd.run.name,
          ...(parent ? { parentThreadId: parent } : {}),
          goal: cmd.run.goal,
          briefTemplate: cmd.run.briefTemplate,
          members: cmd.run.members.map((m) => newMember(m, now)),
          closedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        this.db.putRun(run);
        return this.emitShell({ kind: "run.upserted", run });
      }
      case "run.update": {
        const run = this.requireRun(cmd.runId);
        if (cmd.name !== undefined) run.name = cmd.name;
        if (cmd.goal !== undefined) run.goal = cmd.goal;
        if (cmd.briefTemplate !== undefined) run.briefTemplate = cmd.briefTemplate;
        if (cmd.closedAt !== undefined) run.closedAt = cmd.closedAt;
        return this.saveRun(run, now);
      }
      case "run.member.add": {
        const run = this.requireRun(cmd.runId);
        // Scope changes in the middle of a run: one task was cancelled and
        // another added on the day this issue came from. Adding is an ordinary
        // edit, so adding a member that is already here changes nothing.
        if (run.members.some((m) => m.id === cmd.member.id)) return this.emitShell({ kind: "run.upserted", run });
        this.assertRunnable(cmd.member.projectId);
        run.members.push(newMember(cmd.member, now));
        return this.saveRun(run, now);
      }
      case "run.member.patch": {
        const run = this.requireRun(cmd.runId);
        const at = run.members.findIndex((m) => m.id === cmd.memberId);
        if (at < 0) throw new EngineError("not_found", `run ${cmd.runId} has no member ${cmd.memberId}`);
        // A move names the project the member lands in, so it is the third way
        // a member could be put into a local project.
        if (cmd.patch.projectId !== undefined) this.assertRunnable(cmd.patch.projectId);
        // `review` is issue #45's field. It is merged like any other and never
        // read here, which is what lets the two halves land separately.
        run.members[at] = { ...run.members[at]!, ...cmd.patch, updatedAt: now };
        return this.saveRun(run, now);
      }
      case "run.member.remove": {
        const run = this.requireRun(cmd.runId);
        const m = run.members.find((x) => x.id === cmd.memberId);
        if (m && m.threadId) throw new EngineError("dispatched", "a dispatched member is withdrawn, not removed — its thread did the work");
        run.members = run.members.filter((x) => x.id !== cmd.memberId);
        return this.saveRun(run, now);
      }
      case "run.delete": {
        this.db.deleteRun(cmd.runId);
        return this.emitShell({ kind: "run.removed", runId: cmd.runId });
      }
      // Unreachable for a client of the same version. A newer client talking to
      // this daemon lands here, and has to hear so — falling out of the switch
      // would ack a command that never ran.
      default: throw new EngineError("unknown_command", `this daemon does not know the command ${(cmd as { type: string }).type}`);
    }
  }

  /**
   * A message went into the running turn, so the turn also answers that
   * message. Its end is then news again (`LatestTurn.by`), except when the
   * reader wrote into a turn that was the reader's already.
   */
  private foldedInto(threadId: string, messageId: string, now: string): number {
    const by = this.turnBy.get(messageId);
    this.turnBy.delete(messageId);
    return this.mutateThread(threadId, (x) => {
      x.lastMessageAt = now;
      if (x.latestTurn?.by && x.latestTurn.by !== by) delete x.latestTurn.by;
    });
  }

  /** `thread.timer`: set the timer of a thread, or clear it. */
  private setTimer(cmd: Extract<Command, { type: "thread.timer" }>): number {
    const t = this.db.getThread(cmd.threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    if (t.movedTo) throw new EngineError("moved", "thread has been moved to another machine");
    if (cmd.ms === null) {
      if (!t.timer) throw new EngineError("no_timer", "this thread has no timer to clear");
      t.timer = null;
      this.note(t.id, "info", timerNote(null));
      return this.putThreadAndEmit(t);
    }
    // "I am done here" is what archiving says, and a timer would answer it
    // with a turn. Refused by name rather than quietly un-archiving the
    // thread: a row the reader put away must not come back on its own.
    if (t.archivedAt) throw new EngineError("archived", "this thread is archived, so a timer would wake a thread the reader put away. Write to the thread first");
    const ms = Math.round(cmd.ms);
    // The bounds are checked here and not only in the CLI. A client is not
    // to be trusted with them, and a timer quietly clamped is a timer the
    // agent waits the wrong length for with nothing on screen to say so.
    if (!Number.isFinite(ms) || ms < TIMER_MIN_MS || ms > TIMER_MAX_MS) {
      // The number is quoted back as a length only when it is one: a
      // client that sent nonsense is told what it sent, not `NaNs`.
      const asked = Number.isFinite(ms) ? timerLabel(ms) : String(cmd.ms);
      throw new EngineError("bad_timer", `a timer runs between ${timerLabel(TIMER_MIN_MS)} and ${timerLabel(TIMER_MAX_MS)}; ${asked} is outside that`);
    }
    const at = this.now();
    // One timer per thread: a second set replaces the first and carries the
    // chain on, because a thread waiting on two things is waiting on the
    // later of them and there is nothing a reader could read in a list.
    const timer: ThreadTimer = {
      note: timerNoteText(cmd.note),
      lengthMs: ms,
      setAt: new Date(at).toISOString(),
      dueAt: new Date(at + ms).toISOString(),
      firedAt: null,
      round: (t.timer?.round ?? 0) + 1,
    };
    t.timer = timer;
    this.note(t.id, "info", timerNote(timer));
    this.opts.log?.(`timer set thread=${t.id.slice(0, 8)} in=${timerLabel(ms)} round=${timer.round}`);
    return this.putThreadAndEmit(t);
  }

  /**
   * `thread.checkIn`: how often the supervisor hears of this thread. A thread
   * may set it only for one it spawned; a client that names no thread is the
   * reader. The bounds are refused by name and never clamped, as a timer's are.
   */
  private setCheckIn(cmd: Extract<Command, { type: "thread.checkIn" }>, caller: string): number {
    const t = this.db.getThread(cmd.threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    const parent = t.reviewOf ? undefined : t.origin?.parentThreadId ?? t.origin?.remoteParent?.threadId;
    if (!parent) throw new EngineError("no_supervisor", "no thread spawned this one, so nobody checks on it");
    if (caller && caller !== parent) throw new EngineError("forbidden", "only the thread that spawned this one may change its check-ins");
    if (!isCheckInEvery(cmd.every)) throw new EngineError("bad_interval", checkInEveryError(typeof cmd.every === "number" ? timerLabel(cmd.every) : String(cmd.every)));
    t.checkIn = { ...(t.checkIn ?? newCheckIn(this.now())), every: cmd.every };
    return this.putThreadAndEmit(t);
  }

  /**
   * A parent id this daemon can stand behind: a thread it holds, and never the
   * thread that is being created. Everything else — an empty string, a thread
   * on another machine, an id a client invented — becomes `undefined`, so a
   * child is never linked to a parent nobody can paint.
   */
  private knownThread(id: string | undefined, self?: string): string | undefined {
    if (!id || id === self) return undefined;
    return this.db.getThread(id) ? id : undefined;
  }

  /**
   * A parent on another machine that this daemon can reach (#306): a peer it
   * knows by id, and not itself. Everything else becomes `undefined`, as
   * `knownThread` drops an unknown parent, so the thread asks the reader as
   * before rather than wait on a supervisor nobody can reach.
   */
  private knownPeerParent(remote: ThreadOrigin["remoteParent"] | undefined): ThreadOrigin["remoteParent"] | undefined {
    if (!remote || typeof remote.machineId !== "string" || typeof remote.threadId !== "string" || !remote.threadId) return undefined;
    if (remote.machineId === this.machine.machineId) return undefined;
    return peerFor(this.peers(), remote.machineId) ? { machineId: remote.machineId, threadId: remote.threadId, ...(remote.everyFleet === true ? { everyFleet: true as const } : {}) } : undefined;
  }

  /** The peer list the TUI gave this daemon. A test hands in its own. */
  private peers(): PeerMachine[] {
    return this.opts.peers?.() ?? readPeers();
  }

  private requireRun(runId: string): Run {
    const run = this.db.getRun(runId);
    if (!run) throw new EngineError("not_found", `run ${runId} not found`);
    return run;
  }

  /** Store the run and send it whole, the way a timeline item is sent whole. */
  private saveRun(run: Run, now: string): number {
    run.updatedAt = now;
    this.db.putRun(run);
    return this.emitShell({ kind: "run.upserted", run });
  }

  /**
   * The issues a run's task list names, read through the project's forge in
   * its checkout — here, where the forge's command line has the remote and
   * the login.
   */
  async runIssues(projectId: string, numbers: number[]): Promise<{ issues: RunIssue[]; error: string | null }> {
    const p = this.db.getProject(projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    return this.forgeFor(p, { cwd: p.workspaceRoot }).runIssues(numbers.slice(0, 100));
  }

  /**
   * The pull request for a member's branch. The branch is on this machine, so
   * this daemon is the one that can see it.
   */
  async runPullRequest(threadId: string): Promise<RunPullRequest | null> {
    const t = this.db.getThread(threadId);
    if (!t) throw new EngineError("not_found", `thread ${threadId} not found`);
    if (!t.branch) return null;
    const p = this.db.getProject(t.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    try {
      return await this.forgeFor(p, { cwd: t.worktreePath ?? p.workspaceRoot }).runPullRequest(t.branch);
    } catch (e: any) {
      throw new EngineError("gh", e?.message ?? String(e));
    }
  }

  // ---- integrating a run: gates, the queue, the audit, and the one merge ----
  //
  // Every call here is about a branch on *this* machine, so this daemon is the
  // one that can answer. The run record lives on the operator's daemon; these
  // read facts and hand them back.

  /**
   * The member, and a `gh` host in its checkout.
   *
   * `turnRunning` comes from the thread, never from the caller. A client that
   * asked to merge under a running turn would be believed otherwise, and that
   * is the mistake that hid 211 lines of work in the run of 2026-09-16.
   */
  private async memberContext(threadId: string, label: string, state: RunMemberState, allowMerge: boolean): Promise<{ ref: RunMemberRef; host: Forge; base: string }> {
    const t = this.db.getThread(threadId);
    if (!t) throw new EngineError("not_found", `thread ${threadId} not found`);
    const p = this.db.getProject(t.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    if (!t.branch) throw new EngineError("no_branch", `thread ${threadId} is not on a branch`);
    const cwd = t.worktreePath ?? p.workspaceRoot;
    const ref: RunMemberRef = {
      memberId: threadId,
      label,
      threadId,
      machineId: this.machine.machineId,
      branch: t.branch,
      pullRequest: null,
      turnRunning: t.status === "running" || t.status === "starting" || (t.latestTurn?.state === "running"),
      state,
    };
    const base = await this.baseBranch(p, cwd);
    return { ref, host: this.forgeFor(p, { cwd, allowMerge }), base };
  }

  /** The base is the ref a worktree branches from, with the remote stripped:
   *  `origin/main` and `main` name the same branch to `git rev-list`. A
   *  project with a `baseBranch` names it outright; the rest use the
   *  remote's default branch. */
  private async baseBranch(p: Project, cwd: string): Promise<string> {
    if (p.baseBranch) return p.baseBranch;
    return ((await defaultBranchRef(cwd)) ?? "main").replace(/^origin\//, "");
  }

  /** `project.update`: the title, the model, the base branch and the settings of a project. */
  private async updateProject(cmd: Extract<Command, { type: "project.update" }>, now: string): Promise<number> {
    const p = this.db.getProject(cmd.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    if (cmd.title !== undefined) p.title = cmd.title;
    if (cmd.defaultModel !== undefined) p.defaultModel = cmd.defaultModel;
    if (cmd.noChecksReady !== undefined) {
      if (p.kind === "local") throw new EngineError("unsupported", `${p.title} is a local project: it has no pull request, so it has no checks`);
      if (cmd.noChecksReady) p.noChecksReady = true; else delete p.noChecksReady;
    }
    if (cmd.baseBranch !== undefined) {
      const base = cmd.baseBranch?.trim() || null;
      // A local project has no remote, so it has no branch to work from.
      // Refuse by name rather than record a base nothing reads.
      if (p.kind === "local" && base !== null) throw new EngineError("unsupported", `${p.title} is a local project: it has no repository, so it has no base branch`);
      // Two projects of one repository on one base are one row in the
      // sidebar, and a new thread could land on either. Refuse the move
      // and name the project that already holds the base.
      const clash = p.repositoryIdentity !== null && this.db.listProjects().find((q) => q.id !== p.id && q.repositoryIdentity === p.repositoryIdentity && (q.baseBranch ?? null) === base);
      if (clash) throw new EngineError("exists", `${clash.title} already works from ${base ?? "the remote's default branch"}`);
      if (base !== null) {
        if (!(await isBranchName(base))) throw new EngineError("no_branch", `${base} is not a branch name`);
        // Fetch it first: the branch may be newer than the last fetch. A
        // fetch that fails leaves the check to what is here.
        if (isGitRepo(p.workspaceRoot)) await fetchBranch(p.workspaceRoot, base);
        if (!isGitRepo(p.workspaceRoot) || !(await baseBranchRef(p.workspaceRoot, base))) throw new EngineError("no_branch", `${p.repositoryIdentity ?? p.title} has no branch ${base}`);
        p.baseBranch = base;
      } else {
        delete p.baseBranch;
      }
    }
    p.updatedAt = now;
    this.db.putProject(p);
    if (cmd.defaultModel !== undefined) await this.followModels(this.db.listThreads().filter((t) => t.projectId === p.id).map((t) => t.id));
    return this.emitShell({ kind: "project.upserted", project: p });
  }

  /** A project's forge, in a checkout: the real one, or the fake a test
   *  handed in. This is the one place the engine picks a forge (#251). */
  private forgeFor(p: Project, options: ForgeOptions): Forge {
    if (this.opts.forge) return this.opts.forge(forgeKind(p), options);
    return presetForge(options, this.presetFor(p));
  }

  /**
   * The verbs a project's forge is made of (#251, step 2): the approved
   * extension of the narrowest scope that provides a forge, else the GitHub
   * preset covey ships. An extension that provides one and may not run gives
   * a refusal, never the built-in: a project that chose its own forge is not
   * served another one in silence.
   */
  presetFor(p: Project): Preset {
    return this.extensions.forgePreset(p, fleetOf(this.machine.settings.fleet)) ?? this.builtinFor(p);
  }
  private builtinFor(p: Project): Preset {
    const kind = forgeKind(p);
    return this.builtins[kind] ?? (this.builtins[kind] = builtinPreset(kind));
  }
  private builtins: Partial<Record<ForgeKind, Preset>> = {};

  /**
   * The addresses of `#N` and `!N` in a project (#282): the link templates of
   * its forge preset, with its repository put in. The preset is the one
   * `presetFor` chooses, so a project's own forge gives its own links, and the
   * local forge gives none. A project with no repository gets none.
   */
  linksOf(p: Project): ForgeLinks {
    if (p.kind === "local" || !p.repositoryIdentity) return {};
    const own = this.opts.forge ? null : this.extensions.forgeLinks(p, fleetOf(this.machine.settings.fleet));
    return resolveLinks(own ?? this.builtinFor(p).links, p.repositoryIdentity);
  }

  /** The project as a client reads it: the row, with the links of its forge (#282). */
  private projectOut(p: Project): Project {
    const { links: _stored, ...row } = p;
    const links = this.linksOf(p);
    this.sentLinks.set(p.id, JSON.stringify(links));
    return Object.keys(links).length ? { ...row, links } : row;
  }
  /** The links each project was last sent with, so a change of extension sends again only the projects it changed. */
  private sentLinks = new Map<string, string>();

  /** Send again each project whose links an extension changed (#282). */
  private resendLinks() {
    for (const p of this.db.listProjects()) {
      const was = this.sentLinks.get(p.id);
      if (was !== undefined && was !== JSON.stringify(this.linksOf(p))) this.emitShell({ kind: "project.upserted", project: p });
    }
  }

  /** The kind of a project's forge as the loop uses it: its preset's, so a project's own extension decides. */
  forgeKindOf(p: Project): ForgeKind {
    return this.opts.forge ? this.opts.forge(forgeKind(p), { cwd: p.workspaceRoot }).kind : this.presetFor(p).kind;
  }

  /**
   * `covey forge test` (#251): try the forge of a thread's project. The
   * thread's own branch, pull request and issue are what the reads are tried
   * with. What a command printed goes through the thread's redactor first,
   * because the commands run with the secrets their manifest names.
   */
  async forgeTest(p: { threadId: string; verb?: string; args?: Record<string, unknown>; pr?: number; issue?: number; branch?: string }) {
    const t = this.db.getThread(p.threadId);
    const project = t && this.db.getProject(t.projectId);
    if (!t || !project) throw new EngineError("not_found", `no thread ${p.threadId}`);
    const input = {
      cwd: t.worktreePath ?? project.workspaceRoot,
      branch: p.branch ?? t.branch,
      base: t.pullRequest?.base ?? project.baseBranch ?? "main",
      pr: p.pr ?? t.pullRequest?.number ?? null,
      issue: p.issue ?? t.issue?.number ?? null,
    };
    const one = p.verb ? { verb: p.verb, ...(p.args ? { args: p.args } : {}) } : undefined;
    return this.redact(t.id, await runForgeTest(this.presetFor(project), input, one));
  }

  // ---- the loop: an issue, a pull request, and the answer (#94) -----------
  //
  // A thread takes an issue, opens a pull request through the daemon that
  // holds its branch, and the daemon watches the pull request. Each answer
  // GitHub gives — a checks verdict, a review, a comment, a merge — reaches
  // the thread as a turn, which resumes a session the engine released. The
  // record of all three lives on the thread row, so it survives a restart
  // and travels with a move.

  /**
   * Record the issue a thread owns, with its title when `gh` can read it.
   * Two agents must not take one issue: another live thread of the same
   * project on this machine that holds the number is a refusal. Two machines
   * cannot see each other, so the claim is per machine; see DESIGN.md.
   */
  private async takeIssue(t: Thread, issue: number | null, p: Project, retitle = true): Promise<void> {
    if (issue === null) { t.issue = null; this.db.putThread(t); return; }
    if (p.kind === "local") throw new EngineError("unsupported", `${p.title} is a local project: it has no repository, so it has no issues`);
    this.assertIssueFree(t.projectId, issue, t.id);
    const facts = await this.forgeFor(p, { cwd: t.worktreePath ?? p.workspaceRoot }).issue(issue);
    // The row is read again after the `gh` read, never held across it (#237):
    // a rename the reader made in that second must stand.
    t = this.db.getThread(t.id) ?? t;
    const newIssue = t.issue?.number !== issue;
    t.issue = { number: issue, title: facts?.title ?? null, url: facts?.url ?? null, takenAt: new Date().toISOString() };
    // An issue taken is the work changing, said by the thread itself, so the
    // title follows it (#51) — unless a person typed the title.
    if (retitle && newIssue && titleSourceOf(t) !== "user") {
      this.titling.get(t.id)?.abort();
      t.title = issueTitle(issue, facts?.title ?? null);
      t.titleAuto = false;
      t.titleSource = "creator";
    }
    this.db.putThread(t);
    const links = facts?.url ? [{ kind: "issue" as const, label: `#${issue}`, url: facts.url }] : [];
    await this.events.emit([draft("issue.taken", t.id, { number: issue, title: facts?.title ?? null }, links)], { shared: { notes: () => [{ tone: "info", text: `Took issue #${issue}${facts?.title ? ` (${facts.title})` : ""}.` }] } satisfies Shared });
  }

  /**
   * Refuse a run member placed in a local project.
   *
   * A run is the fourth act that needs a repository, beside an issue, a pull
   * request and a base branch — and the only one whose damage is done before
   * any refusal could arrive. Dispatch makes one thread per task, each lands
   * in the project's one directory, and several agents then edit the same
   * files with no branch, no worktree and no checkpoint between them.
   *
   * Only a member whose project is on *this* machine can be read here, which
   * is every member of a run a local project could have started: a pool is one
   * repository or one local name, and `placementMachines` offers only machines
   * that hold it. The client says the same sentence first (`startRun`), so a
   * reader never reaches a placement.
   */
  private assertRunnable(projectId: string | null | undefined): void {
    if (!projectId) return;
    const p = this.db.getProject(projectId);
    if (p?.kind === "local") throw new EngineError("unsupported", `${p.title} is a local project: a run needs a repository, because every member works on a branch of its own`);
  }

  /** Refuse an issue number that is not one, or that another live thread of the project holds. */
  private assertIssueFree(projectId: string, issue: number, self: string): void {
    if (!Number.isInteger(issue) || issue <= 0) throw new EngineError("bad_issue", `${issue} is not an issue number`);
    const holder = this.db.listThreads().find((x) => x.id !== self && x.projectId === projectId && !x.archivedAt && !x.movedTo && x.issue?.number === issue);
    if (holder) throw new EngineError("taken", `issue #${issue} is held by thread ${holder.id} (${holder.title})`);
  }

  /**
   * Open a pull request for a thread's branch, record it, and start the watch.
   * The daemon does it because the daemon has the branch, the `gh` login and
   * the `PATH`; the agent only has to ask.
   */
  async openPullRequest(params: { threadId: string; title: string; body?: string; draft?: boolean; maxRounds?: number; merge?: MergePolicy; mergeMethod?: MergeMethod; attachments?: PullRequestAttachment[]; reviews?: number }): Promise<{ number: number; url: string; reviewers: string[] }> {
    const t = this.db.getThread(params.threadId);
    if (!t) throw new EngineError("not_found", `thread ${params.threadId} not found`);
    if (t.movedTo) throw new EngineError("moved", "thread has been moved to another machine");
    // Before the branch test, so the reason the reader reads is the real one:
    // a local project has no repository, which is why it has no branch.
    const local = this.db.getProject(t.projectId);
    if (local?.kind === "local") throw new EngineError("unsupported", `${local.title} is a local project: it has no repository to open a pull request against`);
    if (!t.branch) throw new EngineError("no_branch", `thread ${params.threadId} is not on a branch`);
    if (t.pullRequest && t.watch?.state === "watching") throw new EngineError("exists", `this thread already has pull request #${t.pullRequest.number}; covey is watching it`);
    const title = params.title.trim();
    if (!title) throw new EngineError("bad_title", "a pull request needs a title");
    const p = this.db.getProject(t.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    const cwd = t.worktreePath ?? p.workspaceRoot;
    const host = this.forgeFor(p, { cwd, allowCreate: true, allowAttach: true });
    if (!host.createPullRequest) throw new EngineError("unsupported", "this host cannot open a pull request");
    const base = await this.baseBranch(p, cwd);
    // The body is unwrapped first (#189): GitHub renders one newline inside a
    // paragraph as a line break, and an agent writes its prose wrapped at a
    // terminal's width. The media goes on after, so the URLs it adds, one per
    // line, are never joined into the prose.
    // The media goes up before the push, so a refused file or a refused
    // upload leaves nothing behind: no branch on the remote, no pull request
    // with a path in its body.
    let body = await this.attachMedia(t, host, unwrapMarkdown((params.body ?? "").trim()), params.attachments ?? []);
    // The issue is the durable place to report, and `Closes #N` closes the
    // loop when the change lands. A body that names the issue is left alone.
    if (t.issue && !new RegExp(`#${t.issue.number}\\b`).test(body)) body = body ? `${body}\n\nCloses #${t.issue.number}` : `Closes #${t.issue.number}`;
    let opened: { number: number; url: string };
    try {
      opened = await host.createPullRequest({ branch: t.branch, base, title, body, draft: !!params.draft });
    } catch (e: any) {
      throw new EngineError("gh", `could not open the pull request: ${(e?.stderr ?? e?.message ?? String(e)).toString().trim().split("\n")[0]}`);
    }
    // Read the row again: the create took a while, and the thread may have moved on.
    const fresh = this.db.getThread(t.id) ?? t;
    fresh.pullRequest = { number: opened.number, url: opened.url, branch: t.branch, base, openedAt: new Date().toISOString() };
    this.startWatch(fresh, opened.number, { maxRounds: params.maxRounds, merge: params.merge, mergeMethod: params.mergeMethod });
    this.putThreadAndEmit(fresh);
    // The reviewers start last, and their failure is a note rather than a
    // throw: the pull request is already open on GitHub, and an error here
    // would tell the agent its own work failed. A review nobody could start
    // is a review nobody is waiting for, so the requirement is not raised.
    let reviewers: string[] = [];
    const shared: Shared = {
      review: async () => {
        try {
          reviewers = await this.startReviewers(fresh.id, reviewCount(params.reviews));
          return { state: "done", detail: `${reviewers.length} reviewer${reviewers.length === 1 ? "" : "s"} started` };
        } catch (e: any) {
          this.note(fresh.id, "warning", `Could not start the automated review of pull request #${opened.number}: ${e?.message ?? String(e)}. The pull request stands, with no review required. Ask again with \`covey pr review\`.`);
          return { state: "failed", detail: String(e?.message ?? e) };
        }
      },
    };
    const w = fresh.watch;
    await this.events.emit([draft("pr.opened", fresh.id, { role: "author", number: opened.number, url: opened.url, branch: t.branch, base, policy: w?.merge ?? "manual", reviews: reviewCount(params.reviews) }, [pullLink(opened)])], { shared });
    return { ...opened, reviewers };
  }

  /**
   * Leave a comment on the thread's pull request, with media when asked
   * (#105). The pull request is the one the thread opened or watches; an
   * agent that wants to comment elsewhere has `gh pr comment`.
   */
  async commentPullRequest(params: { threadId: string; body?: string; attachments?: PullRequestAttachment[] }): Promise<{ number: number; url: string }> {
    const t = this.db.getThread(params.threadId);
    if (!t) throw new EngineError("not_found", `thread ${params.threadId} not found`);
    // A review thread's comment carries the tagline whichever command asked for
    // it. A reader has to be able to tell a machine's review from a person's,
    // and a reviewer that had to remember the marker would one day write a
    // different one — so covey writes it and the reviewer cannot.
    return this.postComment(t, params.body ?? "", params.attachments ?? [], t.reviewOf ? "comment" : null);
  }

  /**
   * Put one comment on the thread's pull request, tagged or plain.
   *
   * The tagline goes on after the unwrap and after the attachment URLs, so it
   * is the last line a reader sees whatever else is in the comment. The
   * signature goes on after that and renders as nothing, so every comment covey
   * posts names the thread that wrote it and no thread ever hears its own words
   * back as news (`integrate/sign.ts`).
   */
  private async postComment(t: Thread, rawBody: string, attachments: PullRequestAttachment[], tag: ReviewVerdict | null): Promise<{ number: number; url: string }> {
    if (t.movedTo) throw new EngineError("moved", "thread has been moved to another machine");
    const number = t.pullRequest?.number ?? t.watch?.number ?? t.reviewOf?.number;
    if (!number) throw new EngineError("no_pull_request", "this thread has no pull request: open one with `covey pr open`, or hand one to covey with `covey pr watch <n>`");
    const p = this.db.getProject(t.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    const cwd = t.worktreePath ?? p.workspaceRoot;
    const host = this.forgeFor(p, { cwd, allowComment: true, allowAttach: true });
    if (!host.commentPullRequest) throw new EngineError("unsupported", "this host cannot comment on a pull request");
    let body = await this.attachMedia(t, host, unwrapMarkdown(rawBody.trim()), attachments);
    if (!body && !tag) throw new EngineError("bad_body", "a comment needs a body or a file to attach");
    if (tag && t.reviewOf) body = tagComment(body, tag, { index: t.reviewOf.index, of: t.reviewOf.of });
    body = signComment(body, t.id);
    let left: { url: string };
    try {
      left = await host.commentPullRequest(number, body);
    } catch (e: any) {
      throw new EngineError("gh", `could not comment on pull request #${number}: ${(e?.stderr ?? e?.message ?? String(e)).toString().trim().split("\n")[0]}`);
    }
    this.rememberPosted(t.id, left.url);
    this.note(t.id, "info", `Commented on pull request #${number}${left.url ? ` (${left.url})` : ""}.`);
    return { number, url: left.url };
  }

  /**
   * Record a comment this thread wrote, so its own watch never delivers it back
   * as news. The signature on the comment is the first answer to that and this
   * is the second: it covers a comment covey posted before it signed them, and
   * costs one write. It is the weaker half — a cursor holds nothing for a watch
   * that has not started, and `gh` lists plenty of comments with no URL — so
   * never read it as the only guard.
   */
  private rememberPosted(threadId: string, url: string): void {
    if (!url) return;
    const fresh = this.db.getThread(threadId);
    if (!fresh?.watch) return;
    const posted = [...(fresh.watch.cursor.posted ?? []), url];
    fresh.watch.cursor.posted = posted.slice(-POSTED_KEPT);
    this.db.putThread(fresh);
  }

  // ---- the automated review: a second thread that reads the change ----
  //
  // A thread that opens a pull request gets a reviewer of its own. The reviewer
  // is an ordinary covey thread — a worktree, a session, a row in the sidebar
  // under the thread that asked for it — with a worktree at the pull request's
  // head, a `reviewer` watch on the same number, and a brief that says what it
  // is for. It comments on the pull request and signs off or asks for changes,
  // and until it signs off covey does not call the pull request ready and an
  // `auto` watch does not merge it. `integrate/review.ts` holds the words and
  // the gate; this part starts the threads and talks to `gh`.

  /**
   * Start automated reviewers on a thread's pull request, and raise what the
   * pull request requires by the same number.
   *
   * @returns the thread id of each reviewer started.
   */
  async requestReview(params: { threadId: string; count?: number }): Promise<{ number: number; reviewers: string[]; required: number }> {
    const t = this.db.getThread(params.threadId);
    if (!t) throw new EngineError("not_found", `thread ${params.threadId} not found`);
    if (t.reviewOf) throw new EngineError("is_review", "this thread is itself a review: a reviewer does not ask for a reviewer");
    const number = t.pullRequest?.number ?? t.watch?.number;
    if (!number) throw new EngineError("no_pull_request", "this thread has no pull request: open one with `covey pr open`, or hand one to covey with `covey pr watch <n>`");
    const count = params.count === undefined ? DEFAULT_REVIEWS : Math.floor(params.count);
    if (!Number.isFinite(count) || count < 1) throw new EngineError("bad_count", "`covey pr review` starts at least one reviewer");
    const reviewers = await this.startReviewers(t.id, count);
    const after = this.db.getThread(t.id);
    return { number, reviewers, required: after?.watch?.review?.required ?? reviewers.length };
  }

  /**
   * Make `count` review threads for one thread's pull request.
   *
   * Each reviewer is created and briefed on its own, and a reviewer that fails
   * to start leaves the ones before it alone: a pull request with one reviewer
   * of two is reviewed less well than asked for, and that is a fact the author
   * is told, while a rollback would leave it reviewed not at all. The
   * requirement counts the reviewers that really started, so the merge gate can
   * never wait for a thread that does not exist.
   */
  private async startReviewers(threadId: string, count: number): Promise<string[]> {
    if (count <= 0) return [];
    const t = this.db.getThread(threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    const pr = t.pullRequest;
    const number = pr?.number ?? t.watch?.number;
    if (!pr || !number) throw new EngineError("no_pull_request", "this thread has no pull request to review");
    const p = this.db.getProject(t.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    const already = t.watch?.review?.reviewers.length ?? 0;
    if (already + count > MAX_REVIEWS) {
      throw new EngineError("too_many", `one pull request may have ${MAX_REVIEWS} automated reviewers at once, and #${number} has ${already}`);
    }
    const title = (await this.forgeFor(p, { cwd: t.worktreePath ?? p.workspaceRoot }).pullRequestByNumber(number).catch(() => null))?.title ?? t.title;
    const started: string[] = [];
    for (let i = 0; i < count; i++) {
      // The seat is read fresh each time: `of` has to count every reviewer the
      // pull request ends up with, so a brief can say "reviewer 2 of 2".
      const live = this.db.getThread(threadId);
      if (!live?.watch || live.watch.state !== "watching") break;
      const index = (live.watch.review?.reviewers.length ?? 0) + 1;
      const of = Math.max(already + count, index);
      const id = randomUUID();
      try {
        await this.createReviewThread(id, live, p, { number, url: pr.url, branch: pr.branch, base: pr.base, index, of, title });
      } catch (e: any) {
        this.note(threadId, "warning", `Could not start reviewer ${index} on pull request #${number}: ${e?.message ?? String(e)}`);
        break;
      }
      this.addReviewer(threadId, { threadId: id, index, state: "reviewing", note: null, startedAt: new Date(this.now()).toISOString(), decidedAt: null });
      started.push(id);
    }
    if (started.length === 0) return [];
    // Every reviewer now says how many there are. A reviewer that started
    // earlier was told a smaller number, and its brief has been read, but the
    // tagline on each later comment is computed from this row — so a reader
    // never sees "reviewer 2 of 2" beside a comment that names no seat at all.
    const required = this.db.getThread(threadId)?.watch?.review?.required ?? 0;
    for (const r of this.db.getThread(threadId)?.watch?.review?.reviewers ?? []) {
      const rt = this.db.getThread(r.threadId);
      if (!rt?.reviewOf || rt.reviewOf.of === required) continue;
      rt.reviewOf = { ...rt.reviewOf, of: required };
      this.putThreadAndEmit(rt);
    }
    const fresh = this.db.getThread(threadId);
    if (fresh) {
      const standing = reviewStanding(fresh.watch?.review);
      this.note(threadId, "info", `Started ${started.length} automated review${started.length === 1 ? "" : "s"} of pull request #${number}. Covey will not call it ready to merge until ${standing.required} sign${standing.required === 1 ? "s" : ""} off. Each reviewer is a thread of its own under this one.`);
      this.putThreadAndEmit(fresh);
    }
    return started;
  }

  /** One review thread: a worktree at the head under review, a watch, a brief. */
  private async createReviewThread(id: string, author: Thread, p: Project, r: { number: number; url: string; branch: string; base: string; index: number; of: number; title: string }): Promise<void> {
    const tree = await this.newWorktree(p, id.slice(0, 8), null, r.branch);
    const now = new Date(this.now()).toISOString();
    const t: Thread = {
      id, projectId: p.id, title: `review #${r.number}${r.of > 1 ? ` (${r.index} of ${r.of})` : ""}`, titleAuto: false, titleSource: "creator", provider: "claude",
      // `agent`, and a child of the thread that asked: the sidebar paints a
      // reviewer under the author, which is where a reader looks for it.
      origin: { by: "agent", client: "covey-review", parentThreadId: author.id },
      sessionId: randomUUID(),
      // The reviewer reads and comments. It never writes to the repository, so
      // it inherits the author's model and the machine's own permission mode
      // and asks for nothing more.
      model: author.model ?? null,
      permissionMode: author.permissionMode,
      permissionModeExplicit: author.permissionModeExplicit,
      streaming: author.streaming ?? this.machine.settings.defaultStreaming ?? false,
      branch: tree.branch, worktreePath: tree.worktreePath, status: "idle", lastError: null,
      pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
      pinnedAt: null, movedTo: null,
      reviewOf: { authorThreadId: author.id, number: r.number, url: r.url, branch: r.branch, base: r.base, index: r.index, of: r.of, startedAt: now },
      // Machinery the reader did not ask for. A client paints it only when the
      // reader asks to see what is hidden, and always when it needs a person.
      hidden: true,
      createdAt: now, updatedAt: now,
    };
    this.db.putThread(t);
    this.startWatch(t, r.number, { role: "reviewer" });
    this.putThreadAndEmit(t);
    const brief = reviewBrief({
      number: r.number, url: r.url, title: r.title, branch: r.branch, base: r.base,
      authorThreadId: author.id, seat: { index: r.index, of: r.of }, issue: author.issue?.number ?? null,
      forge: this.forgeKindOf(p),
    });
    // A turn, not a note: the brief is the reviewer's instruction, and only a
    // turn starts the session that reads it.
    await this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: id, turnId: randomUUID(), text: brief, system: true });
  }

  /** Add one reviewer to the author's record, and raise what the review requires. */
  private addReviewer(authorThreadId: string, record: ReviewerRecord): void {
    const t = this.db.getThread(authorThreadId);
    if (!t?.watch) return;
    const review = t.watch.review ?? { required: 0, reviewers: [] };
    t.watch.review = { required: review.required + 1, reviewers: [...review.reviewers, record] };
    this.db.putThread(t);
  }

  /**
   * One reviewer's verdict, from the review thread itself.
   *
   * The words go on the pull request, where a person reads them beside the
   * change, and the verdict goes on the author's watch, where the merge gate
   * reads it. The comment goes up first: a verdict recorded for a comment that
   * never landed would hold a merge for a reason nobody can see.
   */
  async reviewDecide(params: { threadId: string; verdict: "approve" | "changes"; body?: string; attachments?: PullRequestAttachment[] }): Promise<{ number: number; url: string; state: ReviewerState; signedOff: number; required: number }> {
    const t = this.db.getThread(params.threadId);
    if (!t) throw new EngineError("not_found", `thread ${params.threadId} not found`);
    const r = t.reviewOf;
    if (!r) throw new EngineError("not_a_review", "this thread reviews no pull request: `covey review` runs inside a review thread, which covey starts when a pull request is opened");
    if (params.verdict !== "approve" && params.verdict !== "changes") throw new EngineError("bad_verdict", `${String(params.verdict)} is not a verdict; use approve or changes`);
    const verdict: ReviewVerdict = params.verdict === "approve" ? "approved" : "changes";
    if (verdict === "changes" && !(params.body ?? "").trim()) {
      throw new EngineError("bad_body", "a review that asks for changes needs --body: say what to change and where");
    }
    const left = await this.postComment(t, params.body ?? "", params.attachments ?? [], verdict);
    const state: ReviewerState = verdict === "approved" ? "signedOff" : "changesRequested";
    const review = this.recordVerdict(t, state, firstLine(params.body ?? ""));
    const standing = reviewStanding(review);
    const links = [pullLink({ number: r.number, url: r.url })];
    const base = { author: r.authorThreadId, number: r.number };
    if (verdict === "approved") {
      // The review is over, so the thread hands its worktree back. The author
      // hears the sign-off through its own poll, with the comment beside it:
      // what is on the pull request travels on one channel. The rules say what
      // follows (`signedoff.note`): the note, and then `archiveWhenIdle` and
      // never a plain archive, because `covey review approve` runs from inside
      // the reviewer's own turn, so the thread is always busy at this moment
      // and a direct archive is refused as `busy`. Every reviewer that signed
      // off between #196 and that rule stayed on the sidebar for that reason.
      const text = `Signed off on pull request #${r.number}. ${standing.signedOff} of ${standing.required} automated reviews have signed off. This thread is archived; there is nothing more to do.`;
      await this.events.emit([draft("review.signedOff", t.id, { ...base, signedOff: standing.signedOff, required: standing.required, note: firstLine(params.body ?? "") }, links)],
        { shared: { notes: () => [{ tone: "info", text }] } satisfies Shared });
    } else {
      const text = `Asked for changes on pull request #${r.number}. Covey holds the merge until you sign off, and wakes this thread when the author pushes.`;
      await this.events.emit([draft("review.changesRequested", t.id, { ...base, note: firstLine(params.body ?? "") }, links)],
        { shared: { notes: () => [{ tone: "info", text }] } satisfies Shared });
    }
    return { number: left.number, url: left.url, state, signedOff: standing.signedOff, required: standing.required };
  }

  /**
   * Write one reviewer's standing onto the author's watch.
   *
   * @returns the review as it stands after the write, so the caller can say
   *          what it now adds up to.
   */
  private recordVerdict(reviewThread: Thread, state: ReviewerState, note: string | null): ReviewRequirement {
    const empty: ReviewRequirement = { required: 0, reviewers: [] };
    const r = reviewThread.reviewOf;
    if (!r) return empty;
    const author = this.db.getThread(r.authorThreadId);
    const review = author?.watch?.review;
    if (!author?.watch || !review) return empty;
    const now = new Date(this.now()).toISOString();
    const next: ReviewRequirement = {
      required: review.required,
      reviewers: review.reviewers.map((x) => x.threadId === reviewThread.id
        ? { ...x, state, note: note ?? x.note, decidedAt: state === "reviewing" ? null : now }
        : x),
    };
    author.watch.review = next;
    this.putThreadAndEmit(author);
    return next;
  }

  /**
   * The pull request a reviewer was reading is merged or closed, so its seat is
   * over. The record is marked `dropped` and the author is *not* told: it is
   * reading the same merge on its own watch, and a turn saying the review will
   * never finish on a pull request that has already landed reads as a failure.
   */
  private markReviewerOver(reviewThread: Thread, why: string): void {
    const mine = this.reviewerRecord(reviewThread);
    if (mine && mine.state === "reviewing") this.recordVerdict(reviewThread, "dropped", why);
  }

  /**
   * Archive every reviewer of a thread that is itself being put away.
   *
   * A reviewer outlives nothing: its session is 250 MB and its worktree is a
   * checkout, and the change it was reading is no longer anybody's work. With
   * `record` the verdict is marked `dropped` first, which also keeps the
   * reviewer's own archive from raising a turn on a thread the reader just
   * archived; on a delete there is no record left to mark.
   *
   * **Every live reviewer goes, whatever its verdict.** The seat says what the
   * review decided and never whether the thread was put away: a reviewer that
   * signed off is archived by covey itself, so one that is still here signed
   * off and something refused the archive. Reading `reviewing` as the test for
   * "still on the screen" is what left ten of them under an author the reader
   * had archived hours before. The verdict is marked for a reviewer that had
   * not decided, because only that one is a drop.
   */
  private async windUpReviewers(t: Thread | null | undefined, why: string, record: boolean): Promise<void> {
    for (const r of t?.watch?.review?.reviewers ?? []) {
      const rt = this.db.getThread(r.threadId);
      if (!rt || rt.archivedAt) continue;
      if (record && r.state === "reviewing") this.recordVerdict(rt, "dropped", why);
      await this.archiveWhenIdle(rt.id);
    }
  }

  /**
   * Put away every review thread whose review is already over.
   *
   * A repair, run once at start, beside "anything that was running when we last
   * exited is now idle". A reviewer is archived the moment it signs off and
   * again when its author is put away, so one still on the screen in either of
   * those states is a row some earlier refusal left behind — `archivePending`
   * is memory only, so a daemon restarted between a sign-off and the end of
   * that turn forgets the archive it owed. Without this the row stays for ever:
   * nothing polls it, nothing wakes it, and no reader knows why it is there.
   *
   * The seat on the author's watch answers "what did the review decide", and a
   * `dropped` seat is the one this function will not act on. Most of what writes
   * `dropped` — `windUpReviewers`, `dropReviewer` — belongs to a thread archived
   * or deleted in the same breath, so the sweep never meets one. What it meets
   * is the three ends of a reviewer's own watch, and two of those keep the
   * thread on purpose: a reviewer whose own watch ran out of rounds, which ends
   * `blocked` and says a person has to read the change — the worktree stays on
   * the branch so that person has the half-finished review and the code
   * together — and a merge on a machine that turned `archiveOnMerge` off, which
   * asked for its threads to be kept. A sweep that read `dropped` as "over"
   * would take both away at the next start.
   *
   * The third is a closed pull request, and that one is archived where it
   * happens, after the news. It is named here as well because the archive waits
   * for that turn and `archivePending` is memory only, so a restart inside it
   * loses the archive exactly as a restart inside a sign-off does. The fact
   * read is the *reviewer's own* watch rather than the seat, because here the
   * question really is what became of the pull request: `blocked` is the budget
   * and keeps its thread, `merged` is the machine's choice and keeps its
   * thread, and `closed` has no review left to finish and nobody coming to
   * read it.
   *
   * A reviewer that asked for changes is live work and stays, unless the author
   * it waits on has itself been archived.
   */
  async sweepFinishedReviewers(): Promise<void> {
    for (const t of this.db.listThreads()) {
      if (!t.reviewOf || t.archivedAt || t.movedTo) continue;
      const author = this.db.getThread(t.reviewOf.authorThreadId);
      const seat = author?.watch?.review?.reviewers.find((x) => x.threadId === t.id);
      const why = !author ? "the author is gone"
        : author.archivedAt ? "the thread that wrote the change is archived"
        : !seat ? "the author no longer records this review"
        : seat.state === "signedOff" ? "the review signed off"
        : t.watch?.state === "closed" ? "the pull request was closed"
        : null;
      if (!why) continue;
      this.opts.log?.(`archiving review thread ${t.id.slice(0, 8)} of #${t.reviewOf.number}: ${why}`);
      await this.archiveWhenIdle(t.id);
    }
  }

  /** This review thread's row on the author's watch, when both still exist. */
  private reviewerRecord(reviewThread: Thread): ReviewerRecord | undefined {
    const id = reviewThread.reviewOf?.authorThreadId;
    if (!id) return undefined;
    return this.db.getThread(id)?.watch?.review?.reviewers.find((x) => x.threadId === reviewThread.id);
  }

  /**
   * A review that ended with no verdict: the thread was archived by hand or
   * deleted, or its own watch ran out of rounds. The author is told, because a
   * dropped reviewer can never sign off and the merge would wait for ever.
   *
   * A reviewer that already decided is left alone — archiving is exactly what
   * covey does to a reviewer that signed off, and that is not a drop.
   */
  private async dropReviewer(reviewThread: Thread, why: string): Promise<void> {
    const r = reviewThread.reviewOf;
    if (!r) return;
    const author = this.db.getThread(r.authorThreadId);
    const mine = author?.watch?.review?.reviewers.find((x) => x.threadId === reviewThread.id);
    if (!author || !mine || mine.state !== "reviewing") return;
    const review = this.recordVerdict(reviewThread, "dropped", why);
    const text = describeDropped({ seat: { index: r.index, of: r.of }, number: r.number, url: r.url, why, review });
    // The author is told as a turn while it watches, and as a note when it does
    // not (`dropped.turn`, `dropped.note`).
    const shared: Shared = {
      notes: () => [{ thread: author.id, tone: "warning", text }],
      turn: () => ({ thread: author.id, text, onError: (m) => `${text}\n\n(covey could not deliver this as a turn: ${m})` }),
    };
    await this.events.emit([draft("review.dropped", reviewThread.id, { author: author.id, number: r.number, why, watching: author.watch?.state === "watching" }, [pullLink({ number: r.number, url: r.url })])], { shared });
  }

  // ---- the item view (#108): one number, read and acted on from a client ----

  /**
   * One issue or one pull request of a project, by number. The read runs
   * with `gh` in the project's checkout, so the remote of the checkout is the
   * repository, as it is for every other read here.
   */
  async githubItem(projectId: string, number: number): Promise<GitHubItem> {
    const p = this.db.getProject(projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    if (!Number.isInteger(number) || number <= 0) throw new EngineError("bad_number", `${number} is not an issue or pull request number`);
    return this.readItem(this.forgeFor(p, { cwd: p.workspaceRoot }), number);
  }

  /** The item behind a number, whichever of the two kinds it is. */
  private async readItem(host: Forge, number: number): Promise<GitHubItem> {
    const kind = await host.itemKind(number);
    if (!kind) throw new EngineError("not_found", `#${number} is not an issue or a pull request of this project`);
    const item = kind === "pull" ? await host.pullRequestItem(number) : await host.issueItem(number);
    if (!item) throw new EngineError("gh", `could not read #${number} from the forge`);
    return item;
  }

  /**
   * One act on an issue or a pull request, from a person at a client. The
   * host is built for that one write and nothing else, and every check runs
   * before it: a review on an issue, a merge of an issue, or a review that
   * asks for changes with no body is a refusal before `gh` starts. A thread
   * that holds the number gets a note, and its watch reports the rest as a
   * turn on its next poll.
   */
  async githubAct(projectId: string, number: number, action: GitHubAction, by: string): Promise<GitHubItem> {
    const p = this.db.getProject(projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    if (!Number.isInteger(number) || number <= 0) throw new EngineError("bad_number", `${number} is not an issue or pull request number`);
    const cwd = p.workspaceRoot;
    const kind = await this.forgeFor(p, { cwd }).itemKind(number);
    if (!kind) throw new EngineError("not_found", `#${number} is not an issue or a pull request of this project`);
    const what = kind === "pull" ? "pull request" : "issue";
    let did: string;
    try {
      switch (action?.kind) {
        case "review": {
          if (kind !== "pull") throw new EngineError("bad_action", `#${number} is an issue; a review needs a pull request`);
          const body = (action.body ?? "").trim();
          if (!["approve", "request_changes", "comment"].includes(action.event)) throw new EngineError("bad_action", `${action.event} is not a review event`);
          if (action.event !== "approve" && !body) throw new EngineError("bad_body", "a review that asks for changes, or only comments, needs a body");
          const host = this.forgeFor(p, { cwd, allowReview: true });
          if (!host.reviewPullRequest) throw new EngineError("unsupported", "this host cannot review a pull request");
          await host.reviewPullRequest(number, action.event, body);
          did = action.event === "approve" ? `Approved pull request #${number}` : action.event === "request_changes" ? `Requested changes on pull request #${number}` : `Reviewed pull request #${number} with a comment`;
          break;
        }
        case "comment": {
          const body = (action.body ?? "").trim();
          if (!body) throw new EngineError("bad_body", "a comment needs a body");
          const host = this.forgeFor(p, { cwd, allowComment: true });
          const leave = kind === "pull" ? host.commentPullRequest : host.commentIssue;
          if (!leave) throw new EngineError("unsupported", `this host cannot comment on ${what === "issue" ? "an issue" : "a pull request"}`);
          await leave(number, body);
          did = `Commented on ${what} #${number}`;
          break;
        }
        case "merge": {
          if (kind !== "pull") throw new EngineError("bad_action", `#${number} is an issue; only a pull request merges`);
          const method: MergeMethod = action.method === "squash" || action.method === "rebase" ? action.method : "merge";
          const host = this.forgeFor(p, { cwd, allowMerge: true });
          if (!host.mergePullRequest) throw new EngineError("unsupported", "this host cannot merge a pull request");
          await host.mergePullRequest(number, method);
          did = `Merged pull request #${number} (${method})`;
          break;
        }
        case "close":
        case "reopen": {
          const host = this.forgeFor(p, { cwd, allowClose: true });
          const change = action.kind === "close" ? host.closeItem : host.reopenItem;
          if (!change) throw new EngineError("unsupported", `this host cannot ${action.kind} ${what === "issue" ? "an issue" : "a pull request"}`);
          await change(number, kind);
          did = `${action.kind === "close" ? "Closed" : "Reopened"} ${what} #${number}`;
          break;
        }
        default:
          throw new EngineError("bad_action", `${String((action as { kind?: unknown })?.kind)} is not an action`);
      }
    } catch (e: any) {
      if (e instanceof EngineError) throw e;
      throw new EngineError("gh", `gh refused: ${(e?.stderr ?? e?.message ?? String(e)).toString().trim().split("\n").filter(Boolean).at(-1) ?? "unknown"}`);
    }
    this.opts.log?.(`github act project=${p.id.slice(0, 8)} #${number} ${action.kind} by=${by}`);
    // The thread that holds the number hears about it in its transcript. The
    // watch delivers the review, the comment or the merge itself as a turn.
    const holder = this.db.listThreads().find((t) => t.projectId === p.id && !t.archivedAt && !t.movedTo
      && (t.pullRequest?.number === number || t.watch?.number === number || t.issue?.number === number));
    if (holder) this.note(holder.id, "info", `${did} from ${by}.`);
    return this.readItem(this.forgeFor(p, { cwd }), number);
  }

  /**
   * Put each file up as a user attachment and put its URL in the body. Every
   * check runs before the first upload, and the first refusal stops the whole
   * request. Each file is copied into the thread's attachment store first, so
   * the note names a path a person can drag into the pull request by hand.
   */
  private async attachMedia(t: Thread, host: Forge, body: string, files: PullRequestAttachment[]): Promise<string> {
    if (files.length === 0) return placeAttachments(body, []);
    if (!host.uploadAttachment) throw new EngineError("unsupported", "this host cannot upload an attachment");
    const inputs = files.map((f) => {
      const name = f.name.trim() || basename(f.path);
      if (!existsSync(f.path) || !statSync(f.path).isFile()) throw new EngineError("no_file", `cannot attach ${name}: ${f.path} is not a file on this machine`);
      return { name, path: f.path, bytes: statSync(f.path).size };
    });
    const seen = new Set<string>();
    for (const a of inputs) {
      if (seen.has(a.name)) throw new EngineError("bad_attachment", `two files are called ${a.name}; give each --attach a different name`);
      seen.add(a.name);
    }
    let plan;
    try {
      plan = planAttachments(inputs, (await host.repository()).plan);
    } catch (e) {
      if (e instanceof AttachError) throw new EngineError("bad_attachment", e.message);
      throw e;
    }
    const uploads: UploadedAttachment[] = [];
    for (const [i, a] of plan.entries()) {
      const src = inputs[i]!.path;
      const kept = keepAttachmentFile(t.id, src, a.name);
      let url: string;
      try {
        url = (await host.uploadAttachment({ name: a.name, contentType: a.contentType, bytes: readFileSync(src) })).url;
      } catch (e: any) {
        if (e instanceof UploadRefused) throw new EngineError("upload_refused", describeUploadFailure(a.name, e.status, e.body, kept));
        throw new EngineError("upload_failed", `could not upload ${a.name}: ${(e?.message ?? String(e)).toString().trim().split("\n")[0]}. The file is kept at ${kept}; a person can drag it into the pull request by hand instead. Nothing was pushed and nothing was opened`);
      }
      uploads.push({ name: a.name, kind: a.kind, url });
      this.note(t.id, "info", `Attached ${a.name} (${a.contentType}) as ${url}; a copy is at ${kept}.`);
    }
    try {
      return placeAttachments(body, uploads);
    } catch (e) {
      if (e instanceof AttachError) throw new EngineError("bad_attachment", e.message);
      throw e;
    }
  }

  /** Begin, or begin again, the watch on a pull request. A note says so. */
  private startWatch(t: Thread, number: number, o: { maxRounds?: number; merge?: MergePolicy; mergeMethod?: MergeMethod; role?: WatchRole; review?: ReviewRequirement | null }): void {
    const now = new Date(this.now()).toISOString();
    const rounds = o.maxRounds !== undefined && Number.isFinite(o.maxRounds) ? Math.max(1, Math.floor(o.maxRounds)) : DEFAULT_MAX_ROUNDS;
    const role: WatchRole = o.role === "reviewer" ? "reviewer" : "author";
    // Manual unless said otherwise: green is not an acceptance, and a merge
    // is the one act in the loop that a person cannot take back. A reviewer
    // never merges at all — it reads and it says — so its policy is not a
    // choice a caller gets to make.
    const merge: MergePolicy = role === "author" && o.merge === "auto" ? "auto" : "manual";
    const mergeMethod = mergeMethodOf(o.mergeMethod, "merge");
    t.watch = {
      number, state: "watching", reason: null, merge, mergeMethod, role, rounds: 0, maxRounds: rounds, quiet: 0,
      cursor: emptyCursor(), startedAt: now, polledAt: null, endedAt: null, error: null,
      // The review record belongs to the thread that owns the pull request. A
      // reviewer's own standing is one row inside it, on the author's watch.
      ...(role === "author" ? { review: o.review ?? null } : {}),
    };
    if (role === "reviewer") {
      this.note(t.id, "info", `Reviewing pull request #${number}. Covey sends a turn each time the author pushes, and each comment on the pull request. It sends no checks verdict: the build is the author's work. At most ${rounds} push${rounds === 1 ? "" : "es"} wake this thread, and then a person has to look.`);
      return;
    }
    const who = merge === "auto"
      ? `Merge policy: auto. Covey merges (${mergeMethod}) once the checks pass against the current base and no review asks for changes, never under a running turn.`
      : "Merge policy: manual. A person merges, or switches this thread to auto.";
    this.note(t.id, "info", `Watching pull request #${number}${t.pullRequest?.url ? ` (${t.pullRequest.url})` : ""}. Each checks verdict, review, comment and merge arrives here as a turn. ${who} The watch sends at most ${rounds} turn${rounds === 1 ? "" : "s"} that ask for more work, then hands the thread to a person.`);
  }

  /** End a watch, with the reason in the row and in the transcript. The caller stores the row. */
  private endWatch(t: Thread, state: Exclude<WatchState, "watching">, reason: string): void {
    if (!t.watch) return;
    t.watch = { ...t.watch, state, reason, endedAt: new Date(this.now()).toISOString() };
    const word = state === "blocked" ? "warning" : "info";
    this.note(t.id, word, `${state === "blocked" ? "Blocked" : "Stopped watching"} pull request #${t.watch.number}: ${reason}`);
    this.opts.log?.(`watch ended thread=${t.id.slice(0, 8)} pr=#${t.watch.number} state=${state}`);
  }

  /**
   * Poll every watch that is due. The tick calls this; a test calls it by
   * hand and moves the clock between calls.
   *
   * @returns the threads it polled.
   */
  async pollWatches(): Promise<string[]> {
    const now = this.now();
    const due: Thread[] = [];
    for (const t of this.db.listThreads()) {
      const w = t.watch;
      if (!w || w.state !== "watching" || t.movedTo || t.archivedAt) continue;
      if (this.polling.has(t.id)) continue;
      const wait = w.polledAt === null ? 0 : pollDelayMs(w.quiet);
      if (w.polledAt !== null && now - Date.parse(w.polledAt) < wait) continue;
      due.push(t);
    }
    await Promise.all(due.map((t) => this.pollWatch(t)));
    return due.map((t) => t.id);
  }

  /**
   * Fire every timer that is due. The watch tick calls this; a test
   * calls it by hand and moves the clock between calls.
   *
   * The timer is written down as fired *before* the turn goes, so a dispatch
   * that fails cannot be fired again by the next tick. A timer fires once.
   *
   * @returns the threads it woke.
   */
  async fireTimers(): Promise<string[]> {
    const now = this.now();
    // Which timers are due, and whether one may be fired now. Read twice: once
    // to find the work, and again on each thread as its turn comes round,
    // because the row may have moved in between.
    const ready = (t: Thread | null | undefined): t is Thread => {
      const timer = t?.timer;
      if (!t || !timer || timer.firedAt || t.movedTo || t.archivedAt) return false;
      if (Date.parse(timer.dueAt) > now) return false;
      // A thread that is working does not need waking, and a thread stopped on
      // an approval or a question is waiting on a person rather than on a
      // clock. So the timer stays due and the next tick tries again: nothing is
      // lost, and a turn that asked "is that build done yet?" never lands
      // behind one the reader is reading.
      return !threadIsBusy(t);
    };
    const due = this.db.listThreads().filter(ready);
    // One at a time, not `Promise.all`: each of these starts a session of about
    // 250 MB, and ten timers that came due in the same minute must not be ten
    // processes starting together.
    const woke: string[] = [];
    for (const { id } of due) {
      // Read the thread again, and test it again. The dispatch below is not
      // short — it revives a worktree, starts a session and takes a checkpoint
      // — so by the time the second thread of a batch comes round its row is
      // seconds old, and writing that copy back would undo whatever else
      // touched it. Two things really do: `pollWatches` runs on this same tick,
      // so a watch cursor and its spent round would be rolled back and the same
      // news delivered twice; and a reader who writes to the thread meanwhile
      // would have `status`, `latestTurn` and `lastMessageAt` rolled back under
      // the running turn. `pollWatch` keeps this rule for its own long read.
      const fresh = this.db.getThread(id);
      if (!ready(fresh)) continue;
      const timer: ThreadTimer = { ...fresh.timer!, firedAt: new Date(now).toISOString() };
      fresh.timer = timer;
      this.putThreadAndEmit(fresh);
      woke.push(id);
      this.opts.log?.(`timer fired thread=${id.slice(0, 8)} round=${timer.round} after=${timerLabel(timer.lengthMs)}`);
      // A turn, and not a note: a note is read by a person, and a turn resumes
      // the session the engine released. That is the whole reason a timer
      // exists — it is the watch's rule under another name.
      const shared: Shared = { turn: () => ({ thread: id, text: timerTurn(timer, now), onError: (m) => `The timer was up, but covey could not deliver it as a turn: ${m}. Nothing else will wake this thread.` }) };
      await this.events.emit([draft("timer.fired", id, { round: timer.round, note: timer.note })], { shared });
    }
    return woke;
  }

  /** One poll: read the pull request, work out the news, deliver it once. */
  private async pollWatch(t: Thread): Promise<void> {
    const w = t.watch!;
    const p = this.db.getProject(t.projectId);
    if (!p) return;
    this.polling.add(t.id);
    try {
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      if (nowMs - Date.parse(w.startedAt) >= WATCH_MAX_MS) {
        const hours = Math.round(WATCH_MAX_MS / 3_600_000);
        this.endWatch(t, "blocked", `The watch ran for ${hours} hours without a merge or a close. A person has to look at the pull request.`);
        this.saveWatch(t, [], true);
        return;
      }
      const host = this.forgeFor(p, { cwd: t.worktreePath ?? p.workspaceRoot });
      let facts: Awaited<ReturnType<Forge["pullRequestByNumber"]>>;
      let lineComments: Awaited<ReturnType<Forge["reviewComments"]>>;
      try {
        facts = await host.pullRequestByNumber(w.number);
        lineComments = facts ? await host.reviewComments(w.number) : [];
      } catch (e: any) {
        this.recordPoll(t.id, w.number, (x) => { x.error = String(e?.message ?? e); x.quiet++; }, nowIso);
        return;
      }
      if (!facts) {
        this.recordPoll(t.id, w.number, (x) => { x.error = `pull request #${w.number} could not be read${this.forgeKindOf(p) === "github" ? "; gh may be logged out on this machine" : ""}`; x.quiet++; }, nowIso);
        return;
      }
      // The base head, under either policy. Under `auto` staleness stands
      // between the thread and its merge. Under `manual` the readiness on the
      // row (#172) is nonsense without it: `isStale` refuses on doubt, so an
      // unknown base made every passing check read as stale, and the phone
      // said "6 checks started before the base head is unknown" about a branch
      // that was ready. One `gh` call per poll, and polls are 30 seconds apart
      // at their fastest.
      //
      // It is read here and not below, with the last of the reads rather than
      // the first of the decisions, because everything after this works from
      // the row: a `gh` read with the row in hand is a window for every other
      // writer of it, and a reviewer signing off in that window is #237.
      const base = facts.state === "OPEN" ? await host.baseHead(facts.baseRefName).catch(() => null) : null;
      // The reads took a while. The watch may have ended, or been replaced,
      // while they ran, and a stale answer must not be delivered on top.
      const fresh = this.db.getThread(t.id);
      const live = fresh?.watch;
      if (!fresh || !live || live.state !== "watching" || live.number !== w.number) return;
      const role: WatchRole = live.role === "reviewer" ? "reviewer" : "author";
      // The pull request is the second copy of the review, and the fresher one
      // whenever a write to this row was lost. It is repaired before the gate
      // reads it, so a sign-off already on GitHub does not block the merge for
      // one more poll. The comments are in hand, so this costs no call.
      if (role === "author") {
        const repaired = reconcileReview(live.review, facts.comments);
        if (repaired) {
          live.review = repaired;
          this.opts.log?.(`watch repaired the review thread=${fresh.id.slice(0, 8)} pr=#${live.number} from the pull request`);
        }
      }
      const noChecksGraceMs = this.forgeKindOf(p) === "local" ? 0 : undefined;
      const { events, cursor } = news(facts, lineComments, live.cursor, nowIso, { merge: live.merge, base, role, review: live.review, self: fresh.id, noChecksGraceMs });
      live.cursor = cursor;
      live.polledAt = nowIso;
      live.error = null;
      live.quiet = events.length ? 0 : live.quiet + 1;

      // Computed under either policy, and kept on the watch (#172). A `manual`
      // watch is the one that most wants it: its whole purpose is to tell a
      // person the branch is ready, and a phone's cover screen has room for
      // that word and nothing else.
      // The review is the one condition here that GitHub knows nothing about,
      // so it is handed in. A `reviewer` watch carries none: a reviewer never
      // merges, and the readiness of the change is the author's row to hold.
      const ready = mergeReadiness(facts, base, live.review, { noChecksReady: p.noChecksReady === true && noChecksSettled(live.cursor, nowIso, noChecksGraceMs) });
      const wasReady = live.readiness?.ready === true;
      live.readiness = ready;
      await this.deliverPoll({ fresh, live, facts, events, ready, wasReady, role, p, nowIso, cwd: t.worktreePath ?? p.workspaceRoot });
    } finally {
      this.polling.delete(t.id);
    }
  }

  /**
   * What a poll found, as events, and what follows each one by the rule table.
   *
   * The poll decided every fact already (`news`, `mergeReadiness`). From here
   * the acts go through the rules: `ready.merge` under `auto`, then — once the
   * batch is whole — the note and the archive of a merge, or the one turn of
   * the batch. `settlePoll` is the step between the two, where the budget and
   * the end of the watch are decided with the whole batch in hand.
   */
  private async deliverPoll(r: PollRun): Promise<void> {
    const { fresh, live, facts, role } = r;
    const links = [pullLink(facts)];
    const drafts: EventDraft[] = [];
    // A ready pull request is news once, and again for an `auto` watch while it
    // still has a merge to try: a refusal that is held by a running turn is
    // tried on the next poll, as it always was.
    // A merge that a running turn holds is one row when the hold starts and the
    // merge's own row when it ends: the polls between write none.
    const holding = live.merge === "auto" && live.cursor.mergeHeld === facts.headRefOid && turnRunning(fresh);
    if (facts.state === "OPEN" && r.ready.ready && (!r.wasReady || (live.merge === "auto" && live.cursor.mergeTried !== facts.headRefOid && !holding))) {
      drafts.push(draft("pr.ready", fresh.id, { role, policy: live.merge, head: facts.headRefOid, method: live.mergeMethod }, links));
    }
    // The finding behind each draft, by position: the batch keeps the drafts' order.
    const findings: (WatchEvent | null)[] = drafts.map(() => null);
    for (const e of r.events) { drafts.push(eventOf(fresh.id, role, e, links)); findings.push(e); }
    if (drafts.length === 0) { this.saveWatch(fresh, facts.comments, false); return; }
    const s: PollShared = {
      tell: r.events, text: "", ctx: null, end: undefined, finished: false, reviewerSpent: false, budgetNotes: [],
      merge: () => this.pollMerge(r),
      notes: (ev) => {
        if (ev.kind === "pr.merged" && s.ctx) return [{ tone: "info", text: describeArchive(r.facts, r.events, s.ctx) }];
        return ev.kind === "watch.budgetSpent" ? s.budgetNotes : [];
      },
      turn: () => {
        if (s.finished || s.tell.length === 0) return null;
        return { thread: fresh.id, text: withLead(s.text, r.lead), onError: (m) => `Could not deliver the news on pull request #${live.number} as a turn: ${m}` };
      },
      lead: (text) => { r.lead = r.lead ? `${r.lead}\n${text}` : text; },
    };
    // A finding that a `handles` run handled (#313) leaves the poll's facts too,
    // so the merge, the budget and the turn all read the batch without it.
    const onHandled = (handled: JournalEvent[], batch: JournalEvent[]) => {
      for (const e of handled) {
        const f = findings[batch.indexOf(e)];
        const at = f ? r.events.indexOf(f) : -1;
        if (at >= 0) r.events.splice(at, 1);
      }
    };
    await this.events.emit(drafts, { shared: s, settle: () => this.settlePoll(r, s), onHandled });
    // The reviewer's budget is spent: the watch ends blocked and the author is
    // told. The note has been written by its rule, so the order is the order of
    // old: the note, then the end of the watch, then the author.
    if (s.reviewerSpent) {
      this.endWatch(fresh, "blocked", `The author pushed ${live.maxRounds} time${live.maxRounds === 1 ? "" : "s"} and this review has not signed off. A person has to read the change.`);
      this.saveWatch(fresh, facts.comments, true);
      await this.dropReviewer(fresh, "its own watch ran out of rounds");
    }
  }

  /**
   * The merge, under `auto`. Nothing in this batch may ask for work, the pull
   * request must be ready by every fact GitHub reports, and the thread must be
   * idle: #45 established that a merge under a running turn hides the commits
   * it is about to push. One try per head, so a refusal is not a loop.
   */
  private async pollMerge(r: PollRun): Promise<ActionOutcome> {
    const { fresh, live, facts, role, p, events } = r;
    if (!(live.merge === "auto" && facts.state === "OPEN" && !events.some((e) => asksForWork(e, role)) && live.cursor.mergeTried !== facts.headRefOid)) {
      return { state: "skipped", detail: "nothing to merge: the policy, the batch or an earlier try says no" };
    }
    if (!r.ready.ready) return { state: "skipped", detail: r.ready.why };
    if (turnRunning(fresh)) {
      live.cursor = { ...live.cursor, mergeHeld: facts.headRefOid };
      this.opts.log?.(`watch holds the merge thread=${fresh.id.slice(0, 8)} pr=#${live.number}: a turn is running`);
      return { state: "skipped", detail: "a turn is running; the next poll tries again" };
    }
    const links = [pullLink(facts)];
    const merger = this.forgeFor(p, { cwd: r.cwd, allowMerge: true });
    try {
      await merger.mergePullRequest!(live.number, live.mergeMethod);
      events.push({ kind: "merged", by: "covey", method: live.mergeMethod } satisfies WatchEvent);
      this.opts.log?.(`watch merged thread=${fresh.id.slice(0, 8)} pr=#${live.number} method=${live.mergeMethod}`);
      return { state: "done", emit: [draft("pr.merged", fresh.id, { role, by: "covey", method: live.mergeMethod }, links)] };
    } catch (e: any) {
      live.cursor = { ...live.cursor, mergeTried: facts.headRefOid, mergeHeld: null };
      const error = String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0] ?? "gh failed";
      events.push({ kind: "mergeFailed", error } satisfies WatchEvent);
      return { state: "failed", detail: error, emit: [draft("pr.mergeFailed", fresh.id, { role, error }, links)] };
    }
  }

  /**
   * The decisions that need the whole batch, made once the merge has had its
   * try: whether the watch ends, and whether the round budget is spent. The
   * acts that follow are the rules'.
   *
   * A batch that ends the watch skips the budget, under either role. The pull
   * request is over, so there is no work to hold back and no budget left to
   * spend — and `news` collects a reviewer's `head` event before its `MERGED`
   * return, so `[head, merged]` is a real batch.
   */
  private settlePoll(r: PollRun, s: PollShared): EventDraft[] {
    const { fresh, live, facts, role, events, nowIso } = r;
    if (events.length === 0) { this.saveWatch(fresh, facts.comments, false); s.finished = true; return []; }
    const ctx = {
      branch: fresh.pullRequest?.branch ?? fresh.reviewOf?.branch ?? fresh.branch ?? "",
      rounds: live.rounds, maxRounds: live.maxRounds, merge: live.merge,
      role, review: live.review, base: fresh.reviewOf?.base ?? facts.baseRefName,
      noChecksReady: r.p.noChecksReady === true, forge: this.forgeKindOf(r.p),
    };
    s.ctx = ctx;
    const end = events.find(endsWatch);
    s.end = end;
    const out: EventDraft[] = [];
    let tell = events;
    if (!end && events.some((e) => asksForWork(e, role)) && live.rounds >= live.maxRounds) {
      const spent = (held: WatchEvent[], first: boolean) => draft("watch.budgetSpent", fresh.id,
        { role, number: live.number, rounds: live.rounds, maxRounds: live.maxRounds, held: held.map((e) => e.kind), first }, [pullLink(facts)]);
      if (role === "reviewer") {
        // A review that may not read another push can never sign off, so the
        // watch stops and the author is told at once. The rules write the note
        // and make no turn; `deliverPoll` does the rest.
        s.budgetNotes = [{ tone: "warning", text: describeNews(facts, events, { ...ctx, spent: true }) }];
        s.reviewerSpent = true;
        s.tell = [];
        return [spent(events, false)];
      }
      // An author does not end. The budget bounds the work covey asks a thread
      // for, and never the watch — #199: the work-asking news becomes a note a
      // person reads, covey says once that it stopped waking the thread, and the
      // poll goes on, so a sign-off, a green check and the merge still arrive.
      const split = splitForBudget(events, role);
      tell = split.tell;
      const first = !live.spentAt;
      s.budgetNotes = [{ tone: "warning", text: describeNews(facts, split.hold, { ...ctx, spent: true }) }];
      if (first) {
        live.spentAt = nowIso;
        // The last clause is not a detail: a base that moved asks for no work
        // and so still arrives as a turn, and an agent that read this note as
        // "do nothing further" would leave the branch behind for ever.
        s.budgetNotes.push({ tone: "warning", text: `Covey sent ${live.maxRounds} turn${live.maxRounds === 1 ? "" : "s"} that asked for more work on pull request #${live.number}, and stops waking this thread for more. A person has to look at what is left, which the note above holds. Covey goes on watching: a review that signs off, a checks verdict with nothing to fix, and the merge still arrive here — and so does a base branch that moved, which costs no round, so go on merging it in and pushing.` });
      }
      this.opts.log?.(`watch budget spent thread=${fresh.id.slice(0, 8)} pr=#${live.number} held=${split.hold.map((e) => e.kind).join(",")}`);
      out.push(spent(split.hold, first));
    }
    s.tell = tell;
    // Nothing survived the split: the whole batch was work. The cursor still
    // has to be kept, or the same news comes round again on the next poll.
    if (tell.length === 0) { this.saveWatch(fresh, facts.comments, true); return out; }
    // A round is budget for work still to come, and a pull request that is
    // over has none.
    if (!end && tell.some((e) => asksForWork(e, role))) live.rounds++;
    ctx.rounds = live.rounds;
    s.text = describeNews(facts, tell, ctx);
    if (end) this.endWatch(fresh, end.kind, this.watchEndReason(end));
    this.saveWatch(fresh, facts.comments, true);
    // The pull request is over, so the reviewer's seat is too. The author is
    // not told: it is reading the same merge on its own watch.
    if (end && role === "reviewer") this.markReviewerOver(fresh, end.kind === "closed" ? "the pull request was closed" : "the pull request was merged");
    this.opts.log?.(`watch news thread=${fresh.id.slice(0, 8)} pr=#${live.number} events=${tell.map((e) => e.kind).join(",")} rounds=${live.rounds}/${live.maxRounds}`);
    return out;
  }

  /** Why the watch stopped, in the one sentence the row keeps. */
  private watchEndReason(ev: Extract<WatchEvent, { kind: "merged" | "closed" }>): string {
    if (ev.kind === "closed") return "The pull request was closed without a merge.";
    return ev.by === "covey" ? `Covey merged the pull request (${ev.method}) under the auto policy.` : "The pull request was merged.";
  }

  /**
   * Archive a thread whose work is over, now or when its turn ends.
   *
   * Two things stand in the way, and they end differently.
   *
   * A message nobody has answered keeps the thread for good: whoever wrote it
   * has said the loop is not over, and a merge must not archive the thread out
   * from under their question. That is the queue here, and the `archivePending`
   * line in `turn.send` is the same rule for a message written after this poll.
   * A message written *during* a turn of a live session is neither: it folds
   * into that turn, so the agent answers it before the turn ends.
   *
   * A session that still owes somebody something only *delays* it. Archiving
   * drops the session and takes the worktree back, so it must never happen
   * under a running turn, an approval that waits, or a background task — which
   * leaves no running turn behind (#156) and dies with its process, which is
   * the whole of why `sessionBusy` exists. The thread is remembered instead,
   * and `finishTurn` archives it at the end of the turn that the task's own
   * report opens. A task that never reports leaves the thread on the screen,
   * which is the safe way for this to fail.
   */
  private async archiveWhenIdle(threadId: string, afterTurn = false): Promise<void> {
    const t = this.db.getThread(threadId);
    if (!t || t.archivedAt || t.movedTo) { this.archivePending.delete(threadId); return; }
    if ((this.queues.get(threadId)?.length ?? 0) > 0) { this.archivePending.delete(threadId); return; }
    // `afterTurn` is the call from `finishTurn`, which runs inside the result
    // handler: the CLI clears its own bookkeeping after that, so `sessionBusy`
    // there still counts the turn that has just ended. `owes` is the half of it
    // that outlives a turn, and is the right question at that moment.
    // A `worktree` run holds the worktree (#313); `startQueued` asks again when it ends.
    const busy = this.holds.has(threadId) || (afterTurn
      ? !!this.sessions.get(threadId)?.owes
      : t.latestTurn?.state === "running" || this.sessionBusy(threadId));
    if (busy) {
      this.archivePending.add(threadId);
      return;
    }
    this.archivePending.delete(threadId);
    await this.dispatch({ commandId: randomUUID(), type: "thread.archive", threadId, archived: true })
      .catch((e: any) => this.note(threadId, "warning", `Could not archive this thread: ${e?.message ?? String(e)}`));
  }

  /**
   * Write what a poll worked out, onto the row as it is now.
   *
   * A poll holds its thread across a `gh` read that takes a second or more,
   * and the daemon goes on writing that row while the read runs: a reviewer
   * signs off, a timer is set, a usage limit is armed, a title lands. A write
   * of the whole row puts covey's own copy of all of it back. The one that
   * cost a reader a merge was the verdict (#237) — the sign-off was already on
   * the pull request and behind the watch's cursor, so nothing read it again
   * and the pull request waited for a review that had signed off.
   *
   * A poll owns its watch and nothing else, so that is all it writes.
   * `review` is not the poll's either: it is the author's record of what its
   * reviewers decided, and only `reviewDecide` and `reconcileReview` move it.
   * So the row's own review stands, with whatever the pull request said about
   * it laid back over the top — the one direction that can only add.
   */
  private saveWatch(t: Thread, comments: readonly CommentEntry[], emit: boolean): void {
    const fresh = this.db.getThread(t.id);
    const w = t.watch;
    // `recordPoll`'s guard, for the write rather than for the read: the row may
    // have been handed another pull request while the poll ran, and a watch
    // this poll is about to end must not land on top of that one. A row with no
    // watch at all is the same answer — this poll no longer describes it — so
    // it is refused here rather than given its watch back.
    if (!fresh?.watch || !w || fresh.watch.number !== w.number) return;
    const mine = fresh.watch.review;
    fresh.watch = w.role === "reviewer" || mine === undefined
      ? w
      : { ...w, review: reconcileReview(mine, comments) ?? mine };
    if (emit) this.putThreadAndEmit(fresh);
    else this.db.putThread(fresh);
  }

  /** Store what a poll found out about itself, on the row as it is now. */
  private recordPoll(threadId: string, number: number, fn: (w: PullRequestWatch) => void, nowIso: string): void {
    const fresh = this.db.getThread(threadId);
    if (!fresh?.watch || fresh.watch.state !== "watching" || fresh.watch.number !== number) return;
    fn(fresh.watch);
    fresh.watch.polledAt = nowIso;
    this.putThreadAndEmit(fresh);
  }

  /** The gate for one member: CI, staleness, conflicts, the turn, the evidence. */
  async runGate(threadId: string, label: string, state: RunMemberState, evidence: RegressionEvidence | null): Promise<GateVerdict> {
    const { ref, host, base } = await this.memberContext(threadId, label, state, false);
    const [pr, head] = await Promise.all([host.pullRequest(ref.branch), host.baseHead(base)]);
    return gateMember({ member: ref, pr, base: head, evidence });
  }

  /** The size and the files of a member's branch, which the merge order reads. */
  async runMemberDiff(threadId: string): Promise<MemberDiff | null> {
    const { ref, host } = await this.memberContext(threadId, "", "review", false);
    const pr = await host.pullRequest(ref.branch);
    if (!pr) return null;
    return {
      branch: ref.branch,
      additions: pr.additions,
      deletions: pr.deletions,
      files: pr.files,
      mergeable: pr.mergeable,
      mergeStateStatus: pr.mergeStateStatus,
    };
  }

  /** The merge order for a whole run. Pure, and one implementation for every client. */
  runQueue(entries: QueueEntryWire[]): QueuePosition[] {
    return buildQueue(entries);
  }

  /** Merge one member. The gate is read fresh here and the audit runs after. */
  async runMerge(params: {
    threadId: string; label: string; state: RunMemberState;
    evidence: RegressionEvidence | null; actor: MergeParty;
    method?: "merge" | "squash" | "rebase"; queue?: QueuePosition[];
  }): Promise<{ merged: boolean; verdict: GateVerdict; audit: AuditFinding[] }> {
    const { ref, host, base } = await this.memberContext(params.threadId, params.label, params.state, true);
    const result = await mergeMember(host, {
      member: ref, base, evidence: params.evidence, actor: params.actor,
      method: params.method, queue: params.queue,
    });
    return result.merged
      ? { merged: true, verdict: result.verdict, audit: result.audit }
      : { merged: false, verdict: result.verdict, audit: [] };
  }

  /** What a merged member's branch still holds that the base branch does not. */
  async runAudit(threadId: string, label: string): Promise<AuditFinding | null> {
    const { ref, host, base } = await this.memberContext(threadId, label, "merged", false);
    return findingFor(ref, base, await host.revList(base, ref.branch));
  }

  private async startTurn(threadId: string, turnId: string, text: string, attachments: Attachment[], titleText = text): Promise<number> {
    const t = this.db.getThread(threadId)!;
    const p = this.db.getProject(t.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    await this.reviveWorktree(t, p);
    const cwd = t.worktreePath ?? p.workspaceRoot;
    const session = await this.ensureSession(t);
    const now = new Date().toISOString();
    // snapshot the working tree before the agent touches it
    const before = await captureCheckpoint(cwd, `${threadId}/${turnId}/before`).catch(() => null);
    this.db.putCheckpoint({ threadId, turnId, beforeTree: before, afterTree: null, cwd });
    // The agent cannot read the note that the archive wrote, so the first
    // turn after it carries the same news at its head. The list stays until a
    // turn answers: a turn that dies on the credentials or the usage limit is
    // sent again by `restartWork`, and that turn must carry it too.
    const stopped = t.stoppedProcesses?.length ? t.stoppedProcesses : null;
    const heads = [t.continuedFrom?.preface, stopped && stoppedPreface(stopped)].filter((h): h is string => !!h);
    session.sendTurn(turnId, [...heads, text].join("\n\n"), attachments);
    const fresh = this.db.getThread(threadId)!;
    const firstMessage = fresh.lastMessageAt === null;
    const by = this.turnBy.get(turnId);
    this.turnBy.delete(turnId);
    fresh.latestTurn = { turnId, state: "running", startedAt: now, completedAt: null, ...(by ? { by } : {}) };
    fresh.lastMessageAt = now;
    fresh.status = "running";
    // A thread is named by its first message only — later turns must not
    // rename it, because a title that changes with every turn is a row the
    // reader can no longer find. Taking an issue is the one later rename
    // (`takeIssue`). The first line stands in at once; a weak model improves
    // on it a few seconds later.
    const nameIt = titleIsAuto(fresh) && (firstMessage || fresh.title === "New thread");
    // A thread whose first turn failed is still named from that first
    // message, and never from the sentence covey sends to start again.
    const nameFrom = nameIt ? this.namedBy.get(threadId)?.text ?? titleText : titleText;
    const derived = fallbackTitle(nameFrom);
    if (nameIt) { fresh.title = derived; fresh.titleAuto = true; fresh.titleSource = "auto"; this.namedBy.set(threadId, { turnId, text: nameFrom }); }
    const seq = this.putThreadAndEmit(fresh);
    if (nameIt) void this.autoTitle(threadId, nameFrom, cwd, derived);
    return seq;
  }

  /**
   * The end of a turn, for the title. A turn that named the thread and then
   * failed gives the title back, so the thread reads "New thread" and the next
   * turn names it again. Call it before the emit, on the thread that goes out.
   *
   * A turn the usage limit refused is not a failure here: covey holds it and
   * sends it again at the reset, maybe hours later, and maybe after a daemon
   * restart that forgets `namedBy`. The thread keeps the name from the
   * reader's message, which is not the refusal (the title query refuses an
   * error), so the restart sentence never names it.
   */
  private settleTitle(t: Thread, turnId: string | undefined, failed: boolean) {
    const named = this.namedBy.get(t.id);
    if (!named || named.turnId !== turnId) return;
    if (!failed) { this.namedBy.delete(t.id); return; }
    // The text stays in `namedBy`, so the next turn names the thread from it.
    named.turnId = "";
    this.titling.get(t.id)?.abort();
    if (titleIsAuto(t)) t.title = "New thread";
  }

  /**
   * Replace an auto title with one a weak model wrote for the first message.
   * Runs beside the turn: the thread already shows the derived title, so a
   * slow or failed query costs nothing but the improvement.
   */
  private async autoTitle(threadId: string, text: string, cwd: string, derived: string) {
    this.titling.get(threadId)?.abort();
    const abort = new AbortController();
    this.titling.set(threadId, abort);
    try {
      const title = await generateTitle(text, cwd, abort);
      const t = this.db.getThread(threadId);
      // The user may have renamed the thread while the model was thinking,
      // and a turn that failed has given the title back (`settleTitle`).
      if (!title || !t || !titleIsAuto(t) || t.title !== derived) return;
      t.title = title;
      this.putThreadAndEmit(t);
    } catch {
      /* the derived title stands */
    } finally {
      if (this.titling.get(threadId) === abort) this.titling.delete(threadId);
    }
  }

  /** After a turn ends: compute its diff, then start the next queued turn. */
  private async finishTurn(threadId: string, turnId: string) {
    // The turn is over, so the chain it left open is over too. Name it first:
    // that row is the one the reader is looking at.
    this.closeChain(threadId);
    const cp = this.db.getCheckpoint(threadId, turnId);
    if (cp?.beforeTree) {
      const after = await captureCheckpoint(cp.cwd, `${threadId}/${turnId}/after`).catch(() => null);
      this.db.putCheckpoint({ threadId, turnId, beforeTree: cp.beforeTree, afterTree: after, cwd: cp.cwd });
      const summary = after ? await diffCheckpoints(cp.cwd, cp.beforeTree, after) : null;
      const t = this.db.getThread(threadId);
      if (t?.latestTurn?.turnId === turnId) {
        t.latestTurn.diff = summary ?? { files: [], additions: 0, deletions: 0, unavailable: "could not snapshot working tree" };
        this.putThreadAndEmit(t);
      }
    }
    // Messages folded into this turn have been read by now; the marker that
    // says "the agent has not seen this yet" has to go with the turn.
    for (const i of this.db.flaggedUserItems(threadId, "folded")) {
      if (i.turnId !== turnId) continue;
      delete (i as any).folded;
      this.persistItem(i);
    }
    await this.startQueued(threadId);
  }

  /** Start the first message that waits in a thread's queue, or finish what waited for the thread to be idle. */
  private async startQueued(threadId: string): Promise<void> {
    if (this.holds.has(threadId)) return;
    const q = this.queues.get(threadId);
    const next = q?.shift();
    if (!next) {
      // The pull request merged while this thread was working. The archive
      // waited for the turn, and the turn is over.
      if (this.archivePending.has(threadId)) await this.archiveWhenIdle(threadId, true);
      return;
    }
    const item = this.db.getItem(`u:${next.turnId}`);
    if (item && item.kind === "user") { delete item.queued; this.persistItem(item); }
    const t = this.db.getThread(threadId);
    if (t) { t.queuedTurns = q!.length; this.db.putThread(t); }
    await this.startTurn(threadId, next.turnId, next.text, next.attachments).catch((e) => {
      const now = new Date().toISOString();
      this.persistItem({ id: `err:${randomUUID()}`, threadId, turnId: next.turnId, seq: 0, createdAt: now, updatedAt: now, kind: "error", text: `queued turn failed: ${e.message}` });
    });
  }

  /**
   * Keep the finished turn. One row per turn is what makes "how much did last
   * week cost" answerable at all — the thread itself holds only the latest
   * turn, and the next turn overwrites it.
   *
   * A turn the user interrupted is kept too: it still spent tokens.
   */
  private recordTurn(t: Thread, usage: TurnUsage) {
    const turn = t.latestTurn!;
    const state = turn.state === "running" ? "completed" : turn.state;
    this.db.putTurn({
      threadId: t.id,
      turnId: turn.turnId,
      projectId: t.projectId,
      startedAt: turn.startedAt,
      endedAt: turn.completedAt ?? new Date().toISOString(),
      state,
      // The model that did most of the work. `byModel` keeps the rest, so a
      // turn that changed model, or ran a subagent elsewhere, can be re-priced.
      model: usage.byModel[0]?.model ?? this.modelFor(t),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
      estimatedCostUsd: usage.estimatedCostUsd,
      byModel: usage.byModel,
    });
  }

  /**
   * Totals for the turns this machine ran inside a window. The client owns the
   * clock and sends absolute instants, so several machines asked the same
   * question answer about the same period.
   */
  usageReport(q: UsageQuery): UsageReport {
    const since = q.since ?? null;
    const until = q.until ?? null;
    const groupBy: UsageGroupBy = q.groupBy ?? "thread";
    const total = this.db.usageTotals(since, until);
    const groups = groupBy === "machine"
      // One database holds one machine's turns, so the machine's own total is
      // the whole answer.
      ? [{ key: this.machine.machineId, label: this.machine.name, ...total }]
      : this.db.usageGroups(groupBy, since, until);
    return { machineId: this.machine.machineId, machineName: this.machine.name, since, until, groupBy, total, groups };
  }

  /** Drop transcript entries at or after an ISO timestamp (fallback when no uuid is known). */
  private truncateTranscriptByTime(projectKey: string, sessionId: string, iso: string): number {
    const rows = this.db.loadTranscript(projectKey, sessionId, "") ?? [];
    const first = rows.find((e) => typeof e.timestamp === "string" && (e.timestamp as string) >= iso && typeof e.uuid === "string");
    if (!first) return 0;
    return this.db.truncateTranscriptAt(projectKey, sessionId, first.uuid as string);
  }

  async projectGit(projectId: string): Promise<ProjectGit> {
    const p = this.db.getProject(projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    return gitInfo(p.workspaceRoot);
  }

  async turnDiff(threadId: string, turnId?: string): Promise<TurnDiff | null> {
    const cp = this.db.getCheckpoint(threadId, turnId);
    if (!cp?.beforeTree || !cp.afterTree) return null;
    // The checkpoint trees live in the repo, which outlives the worktree they
    // were taken in — so an archived thread's diffs still read, from the project.
    let cwd = cp.cwd;
    if (!existsSync(cwd)) {
      const t = this.db.getThread(threadId);
      const p = t && this.db.getProject(t.projectId);
      if (!p) return null;
      cwd = p.workspaceRoot;
    }
    const [summary, patch] = await Promise.all([diffCheckpoints(cwd, cp.beforeTree, cp.afterTree), patchBetween(cwd, cp.beforeTree, cp.afterTree)]);
    if (!summary) return null;
    return { turnId: cp.turnId, ...summary, patch: patch ?? "" };
  }

  /**
   * One directory under a thread's working directory, for the `@` menu.
   *
   * The whole directory comes back, not the matches for what is typed so far:
   * the client filters as the reader types, so a word costs one request rather
   * than one per keystroke. Nothing outside the working directory is offered —
   * a mention names the thread's own files.
   */
  listThreadDir(threadId: string, dir: string, limit = 500): { dir: string; entries: PathEntry[]; truncated: boolean } {
    const root = this.threadRoot(threadId);
    // An archived thread in a clone has no directory: its worktree is gone and
    // the project is a bare repository, whose insides are nobody's files.
    if (!root) return { dir, entries: [], truncated: false };
    const target = this.underRoot(root, dir || ".", dir);
    // Half a directory name is not an error; it is what typing looks like.
    if (!existsSync(target) || !statSync(target).isDirectory()) return { dir, entries: [], truncated: false };
    const all = readdirSync(target, { withFileTypes: true })
      .map((d) => ({ name: d.name, isDir: d.isDirectory() }))
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    return { dir, entries: all.slice(0, limit), truncated: all.length > limit };
  }

  /**
   * One file under a thread's working directory, as base64.
   *
   * The twin of `listThreadDir`, and it holds the same boundary: a path that
   * leaves the working directory is refused by name. What it adds is a cap,
   * because these bytes cross the socket — a file over it comes back cut short
   * and says so, rather than being refused, so the head of a long log still
   * reaches the reader.
   *
   * Every failure is named apart, which is #132's rule: "not there", "that is
   * a directory" and "outside the thread's directory" send a reader to three
   * different places, and one word for the three sends them to none.
   *
   * **The cap bounds the read and not only the answer.** It reads the first
   * `cap` bytes from the open file rather than the whole of it, which is the
   * rule `readFileAttachment` holds from the other end. `readFileSync` cost
   * the daemon the file's whole weight to send 8 MB of it — 1.5 GB of the
   * process that holds every session on the machine, for one `covey threads
   * get` against a pack file — and above 2 GiB node refuses outright with
   * `ERR_FS_FILE_TOO_LARGE`, which is neither one of the failures named above
   * nor the promise made here that a long file comes back cut short.
   */
  readThreadFile(threadId: string, path: string, maxBytes = MAX_THREAD_FILE_BYTES): { path: string; bytes: string; size: number; truncated: boolean } {
    const root = this.threadRoot(threadId);
    if (!root) throw new EngineError("not_found", "this thread has no working directory: it is archived, and its worktree is gone");
    if (!path) throw new EngineError("bad_path", "name a file under the thread's directory, for example README.md");
    const target = this.underRoot(root, path, path);
    if (!existsSync(target)) throw new EngineError("not_found", `${path} is not in the thread's directory`);
    const stat = statSync(target);
    if (stat.isDirectory()) throw new EngineError("bad_path", `${path} is a directory, not a file`);
    const cap = Math.max(1, Math.min(Math.floor(maxBytes) || MAX_THREAD_FILE_BYTES, MAX_THREAD_FILE_BYTES));
    const want = Math.min(cap, stat.size);
    const buf = Buffer.allocUnsafe(want);
    const fd = openSync(target, "r");
    let read = 0;
    try {
      // A read of a regular file usually answers in full, and `usually` is not
      // a guarantee: a short read would otherwise cut the file at a byte
      // nobody chose.
      while (read < want) {
        const n = readSync(fd, buf, read, want - read, read);
        if (n <= 0) break;
        read += n;
      }
    } finally {
      closeSync(fd);
    }
    return { path, bytes: buf.subarray(0, read).toString("base64"), size: stat.size, truncated: stat.size > read };
  }

  /**
   * Where a thread's files are, or null when it has none.
   *
   * An archived thread in a clone is the null: its worktree has been removed
   * and `gitCwd` falls back to the project, which is a bare repository whose
   * insides are nobody's files.
   */
  private threadRoot(threadId: string): string | null {
    const t = this.db.getThread(threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    const p = this.db.getProject(t.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    const root = this.gitCwd(t, p);
    return existsSync(join(root, "HEAD")) && !existsSync(join(root, ".git")) ? null : root;
  }

  /** `rel` resolved under `root`, or a refusal naming what the caller asked for. */
  private underRoot(root: string, rel: string, asked: string): string {
    const target = resolve(root, rel);
    if (target !== root && !target.startsWith(root + sep)) throw new EngineError("bad_path", `${asked} is outside the thread's directory`);
    return target;
  }

  private mutateThread(threadId: string, fn: (t: Thread) => void): number {
    const t = this.db.getThread(threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    fn(t);
    return this.putThreadAndEmit(t);
  }

  /** Put a thread away, or bring it back, and say so: `thread.archived` is an event. */
  private async setArchived(t: Thread, archived: boolean, now: string): Promise<number> {
    const seq = this.mutateThread(t.id, (x) => { x.archivedAt = archived ? now : null; });
    if (archived) await this.events.emit([draft("thread.archived", t.id, { title: t.title })]);
    return seq;
  }

  /**
   * Empty a thread's conversation and keep the thread (#16).
   *
   * What goes is the conversation and the memory of it: every item, the live
   * process, and the transcript that process would otherwise resume from. What
   * stays is everything else the thread is — its id, its project, its
   * worktree, its branch, its secrets, its issue and its pull request. The
   * turn checkpoints stay as well, because they name real commits. So does any
   * shell the reader has open on it (#10): the shell stands in the worktree,
   * and the worktree is one of the things this keeps — a clear that took the
   * directory somebody had walked to would be clearing more than a
   * conversation.
   *
   * The next message names the thread again, and `startTurn` needs no change
   * for that: it asks `titleIsAuto(t) && (firstMessage || t.title === "New
   * thread")`, and the title alone answers both halves. So `lastMessageAt`
   * stands, which is what keeps the thread where the reader left it — the
   * sidebar orders by that field, and a cleared thread must not fall to the
   * bottom of its project.
   *
   * A title the reader typed is never taken back, which is what `titleAuto`
   * promises everywhere else: a rename clears the flag, `autoTitle` asks the
   * same question before it writes, and a name covey takes here is a name
   * nothing can give back.
   *
   * The guard above reads the turn and the queue, not `sessionBusy`, so a
   * clear does end a session that is answering a background task of its own
   * (#156) under no turn. That is meant: the reader asked for the process to
   * go, and a refusal on a thread the sidebar paints as idle would read as a
   * bug.
   */
  private clearThread(t: Thread): number {
    // The live process holds the conversation in its own memory, so it goes
    // with the rows. The next turn starts a fresh one: `startSession` reads
    // the transcript of `sessionId` to decide whether to resume, and the new
    // id has none.
    this.dropSession(t.id);
    this.db.clearItems(t.id);
    this.db.deleteTranscript(t.id, t.sessionId);
    this.chains.forget(t.id);
    this.forgetAuthFailure(t.id);
    // A title query in flight reads the message of a conversation that has
    // gone, and on an auto-titled thread it would land on the empty one.
    this.titling.get(t.id)?.abort();
    this.namedBy.delete(t.id);
    this.emitThread(t.id, { kind: "thread.cleared" });
    return this.mutateThread(t.id, (x) => {
      x.sessionId = randomUUID();
      if (titleIsAuto(x)) { x.title = "New thread"; x.titleAuto = true; }
      x.latestTurn = null;
      x.status = "idle";
      x.lastError = null;
      x.pendingApprovals = 0;
      delete x.routedAsks;
      // The timer goes with the conversation. What it was for was written in
      // the transcript this has just emptied, so the turn it would send names
      // work the session has no memory of starting. The pull request, the
      // branch and the secrets stay: a clear empties the conversation and
      // nothing else, and a timer is part of the conversation.
      x.timer = null;
      // And the wait on the usage limit, for the same reason twice over: the
      // turn it holds is a turn of the conversation this has just emptied.
      x.usageLimit = null;
      // The words that tell the agent where the old conversation was.
      if (x.continuedFrom?.preface) x.continuedFrom = { ...x.continuedFrom, preface: null };
    });
  }

  // ---- the thread's own shell (#10) -----------------------------------------

  /**
   * Open the thread's shell, or attach to the one already running.
   *
   * One shell per thread, which is what makes a `cd` and a `pnpm test` left
   * running survive a reader shutting the panel: the next open is the same
   * shell, with the same directory and the output it wrote while nobody
   * watched. Shutting the panel does not end it; `terminalClose` does.
   *
   * It starts where the Claude session starts (`threadCwd`), so the reader's
   * `ls` and the agent's `ls` list the same files.
   */
  terminalOpen(p: { threadId: string; cols?: number; rows?: number }): TerminalInfo {
    const t = this.db.getThread(p.threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    const cols = clampSize(p.cols, 80);
    const rows = clampSize(p.rows, 24);
    const live = this.terminals.get(t.id);
    if (live && !live.ended) {
      live.resize(cols, rows);
      return this.terminalInfo(live);
    }
    const cwd = this.threadCwd(t);
    if (!existsSync(cwd)) throw new EngineError("not_found", `${cwd} is gone, so there is nothing to open a shell in`);
    // Past the cap, close the shell that has sat idle longest — never one that
    // is running something, because that is work somebody is waiting for.
    this.closeStalestTerminal();
    const id = randomUUID();
    const term = shellCall(() => new ThreadTerminal(id, {
      threadId: t.id,
      cwd,
      cols,
      rows,
      env: { ...process.env, ...sharedEnv(this.sharedFor(t.projectId)) },
      onEvent: (ev) => this.emitTerminal(id, t.id, ev),
    }));
    this.terminals.set(t.id, term);
    this.opts.log?.(`terminal opened thread=${t.id.slice(0, 8)} shell=${term.shell} cwd=${cwd}`);
    return this.terminalInfo(term);
  }

  terminalInput(terminalId: string, data: string) {
    if (data.length > MAX_TERMINAL_INPUT) throw new EngineError("too_large", `a shell takes ${MAX_TERMINAL_INPUT} characters at a time`);
    const run = this.shellRuns.get(terminalId);
    if (run) { run.proc.write(data); return; }
    const term = this.terminalById(terminalId);
    shellCall(() => term.write(data));
  }

  terminalSignal(terminalId: string, signal: TerminalSignal) {
    const run = this.shellRuns.get(terminalId);
    if (run) { run.proc.signal(signal); return; }
    this.terminalById(terminalId).signal(signal);
  }

  terminalResize(terminalId: string, cols: number, rows: number) {
    const run = this.shellRuns.get(terminalId);
    if (run) { run.resize(clampSize(cols, 80), clampSize(rows, 24)); return; }
    this.terminalById(terminalId).resize(clampSize(cols, 80), clampSize(rows, 24));
  }

  terminalClose(terminalId: string) {
    // A shell already gone is a close that has nothing to do, not an error: a
    // reader who presses ctrl+d twice means it once.
    const run = this.shellRuns.get(terminalId);
    if (run) { run.proc.close(); return; }
    const term = this.findTerminal(terminalId);
    if (!term) return;
    term.close();
    this.terminals.delete(term.threadId);
  }

  // ---- commands from the composer: `!ls` -----------------------------------

  /**
   * Run one command the reader typed after a `!`, in a pty, in the thread's
   * directory.
   *
   * One at a time per thread. A second would share the reader's keyboard with
   * the first, and the panel can show one screen.
   */
  shellRun(p: { threadId: string; command: string; cols?: number; rows?: number }): { itemId: string; terminalId: string } {
    const t = this.db.getThread(p.threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    const command = p.command.trim();
    if (!command) throw new EngineError("bad_body", "write a command after the !");
    if (command.length > MAX_SHELL_COMMAND) throw new EngineError("too_large", `a command takes ${MAX_SHELL_COMMAND} characters at most`);
    for (const run of this.shellRuns.values()) {
      if (run.item.threadId === t.id) throw new EngineError("busy", `\`${run.item.command}\` is still running here; end it first`);
    }
    const cwd = this.threadCwd(t);
    if (!existsSync(cwd)) throw new EngineError("not_found", `${cwd} is gone, so there is nowhere to run the command`);
    const now = new Date().toISOString();
    const terminalId = randomUUID();
    const item: ShellRunItem = {
      id: `sh:${terminalId}`, threadId: t.id, turnId: null, seq: 0, createdAt: now, updatedAt: now,
      kind: "shell", command, cwd, status: "running", exitCode: null, signal: null, terminalId,
      panel: false, drew: false, output: null,
    };
    this.persistItem(item);
    const run = new ShellRun(item, { cols: clampSize(p.cols, 80), rows: clampSize(p.rows, 24), env: { ...process.env, ...sharedEnv(this.sharedFor(t.projectId)) } }, {
      persist: (i) => { this.persistItem(i); },
      emit: (id, threadId, ev) => this.emitTerminal(id, threadId, ev),
      ended: (i, quiet) => {
        this.shellRuns.delete(terminalId);
        if (quiet) return;
        void this.shellTurn(i).catch((e) => this.opts.log?.(`shell turn failed thread=${i.threadId.slice(0, 8)}: ${e?.message ?? e}`));
      },
    });
    this.shellRuns.set(terminalId, run);
    this.opts.log?.(`shell run thread=${t.id.slice(0, 8)} pty=${run.proc.pty} cwd=${cwd}`);
    return { itemId: item.id, terminalId };
  }

  /** End the `!` commands of threads that are going. Nobody is left to read them, so the agent hears nothing. */
  private endShellRuns(threadIds: string[]) {
    const going = new Set(threadIds);
    for (const run of this.shellRuns.values()) {
      if (!going.has(run.item.threadId)) continue;
      run.quiet = true;
      run.proc.close();
    }
  }

  /**
   * Record a `!` command as closed, for a daemon that stopped under it. Its
   * process went with that daemon, so it reads as a hang-up, which is what it
   * was. The agent is not told: the turn would arrive with no reader behind it.
   *
   * Through `persistItem` and never `db.putItem`: the event log is what a
   * client that reconnects replays, and a row changed outside it is a block
   * every open client goes on painting as running.
   */
  private endShellItem(item: ShellRunItem) {
    this.persistItem({ ...item, status: "done", exitCode: null, signal: "SIGHUP", terminalId: null, updatedAt: new Date().toISOString() });
  }

  /** What a `!` command has written so far, for a client that attaches late. */
  shellAttach(terminalId: string): { threadId: string; scrollback: string; cols: number; rows: number } {
    const run = this.shellRuns.get(terminalId);
    if (!run) throw new EngineError("not_found", "that command has ended");
    return { threadId: run.item.threadId, scrollback: this.redact(run.item.threadId, run.proc.scrollback), cols: run.proc.cols, rows: run.proc.rows };
  }

  /**
   * Tell the agent what a `!` command showed, as a turn.
   *
   * The item stands in the transcript where the reader's message would, so
   * no user message is written. The text comes from the stored item, which
   * `persistItem` has already redacted. A turn that is running reads it at
   * its next tool boundary, as a message typed mid-turn does.
   */
  private async shellTurn(ended: ShellRunItem) {
    const t = this.db.getThread(ended.threadId);
    const stored = this.db.getItem(ended.id);
    if (!t || !stored || stored.kind !== "shell") return;
    const text = shellTurnText(stored);
    const running = t.latestTurn?.state === "running";
    const live = this.sessions.get(t.id);
    if (running && live?.running && live.activeTurnId === t.latestTurn!.turnId) {
      live.foldIntoTurn(text);
      return;
    }
    const turnId = randomUUID();
    this.persistItem({ ...stored, turnId });
    if (running) {
      // Behind a turn that cannot read it now, it waits as a queued message
      // covey wrote: a row the reader can cancel, and one a restart rebuilds
      // the queue from. A queue entry with no row is lost to both.
      const now = new Date().toISOString();
      this.persistItem({ id: `u:${turnId}`, threadId: t.id, turnId, seq: 0, createdAt: now, updatedAt: now, kind: "user", text, attachments: [], system: true, queued: true });
      const q = this.queues.get(t.id) ?? [];
      q.push({ turnId, text, attachments: [] });
      this.queues.set(t.id, q);
      this.mutateThread(t.id, (x) => { x.queuedTurns = q.length; });
      return;
    }
    await this.startTurn(t.id, turnId, text, [], `$ ${stored.command}`);
  }

  onTerminal(l: TerminalListener) { this.terminalListeners.add(l); return () => this.terminalListeners.delete(l); }

  /** Everything a panel needs to paint the shell it just attached to. */
  private terminalInfo(term: ThreadTerminal): TerminalInfo {
    return {
      terminalId: term.id, threadId: term.threadId, cwd: term.cwd, shell: term.shell,
      busy: term.busy, exitCode: term.exitCode,
      // Redacted like a timeline item, because a shell prints what it is
      // given: `cat .env` in the worktree is not an agent misbehaving, it is a
      // reader looking, and covey still does not write the value down (#126).
      scrollback: this.redact(term.threadId, term.scrollback),
    };
  }

  private terminalById(terminalId: string): ThreadTerminal {
    const term = this.findTerminal(terminalId);
    if (!term || term.ended) throw new EngineError("not_found", "that shell has ended; open it again");
    return term;
  }

  /**
   * The shell with this id, or null.
   *
   * The map is keyed by thread, because one thread has one shell, so this is
   * the lookup the other way round. A scan rather than a second map:
   * `MAX_TERMINALS` is eight, and two maps that can disagree about which shell
   * is which is a bug that reads as somebody else's output.
   */
  private findTerminal(terminalId: string): ThreadTerminal | null {
    for (const term of this.terminals.values()) if (term.id === terminalId) return term;
    return null;
  }

  /**
   * Pass one thing the shell said on to whoever is watching it.
   *
   * The thread is a parameter and not a lookup, because the last event a shell
   * sends is `exit` and by then the shell is very often out of the map already
   * — `closeTerminalsOf` took it out when the thread was archived. A lookup
   * that threw here threw inside a child process's own event handler, which is
   * the daemon going down rather than a shell ending.
   */
  private emitTerminal(terminalId: string, threadId: string, ev: TerminalEvent) {
    if (ev.kind === "exit") {
      const held = this.terminals.get(threadId);
      if (held?.id === terminalId) this.terminals.delete(threadId);
    }
    // Redacted like a timeline item: a shell prints what it is given, and covey
    // still does not write a secret's value down (#126).
    const out = ev.kind === "output" ? { ...ev, data: this.redact(threadId, ev.data) } : ev;
    for (const l of this.terminalListeners) l(terminalId, out);
  }

  /** Close the shell of these threads, because the threads themselves are going. */
  private closeTerminalsOf(threadIds: string[]) {
    this.endShellRuns(threadIds);
    for (const id of threadIds) {
      const term = this.terminals.get(id);
      if (!term) continue;
      term.close();
      this.terminals.delete(id);
    }
  }

  private closeStalestTerminal() {
    if (this.terminals.size < MAX_TERMINALS) return;
    let oldest: ThreadTerminal | null = null;
    for (const term of this.terminals.values()) {
      if (term.busy) continue;
      if (!oldest || term.touchedAt < oldest.touchedAt) oldest = term;
    }
    // Every shell is running something. Refuse rather than cut one short:
    // eight builds in flight is a reader who knows what they are doing.
    if (!oldest) throw new EngineError("busy", `all ${MAX_TERMINALS} shells on this machine are running something`);
    oldest.close();
    this.terminals.delete(oldest.threadId);
  }

  // ---- worktrees ------------------------------------------------------------

  /** Clones in flight, by bare repository path. Two creates for one repository
   *  that arrive together wait on one clone. */
  private clones = new Map<string, Promise<{ ok: true; url: string } | { error: string }>>();

  /**
   * Clone a repository, in the way that makes sense on this machine.
   *
   * The caller's URL names the repository; `cloneUrlsFor` says how this
   * machine reaches it. The whole fleet gets one URL from the client, and each
   * daemon works out its own here, so a machine that clones by https and one
   * that clones by ssh both get the project.
   */
  private cloneOnce(url: string, root: string): Promise<{ ok: true; url: string } | { error: string }> {
    let p = this.clones.get(root);
    if (!p) {
      p = cloneUrlsFor(url).then((urls) => cloneBare(urls, root)).finally(() => this.clones.delete(root));
      this.clones.set(root, p);
    }
    return p;
  }

  /**
   * A worktree for a new thread in `p`, named by the thread's prefix.
   *
   * `carry` names a branch the thread had elsewhere. When `origin` has it the
   * worktree opens on that branch, so a moved thread keeps its commits; when
   * it does not, the thread starts from the default branch like any other, and
   * `carried` says which happened. Only a `covey/` branch is carried: a thread
   * from before worktrees names the checkout's own branch, and `main` is not
   * a branch to check out beside a clone.
   *
   * A `checkout` that is not a git repository, or one with nothing to branch
   * from, has no worktree to give: the thread works in the directory, as
   * every thread there did before projects were clones. A clone without its
   * repository is an error, because a bare repository is nowhere to work.
   */
  private async newWorktree(p: Project, name: string, carry: string | null, review: string | null = null): Promise<{ worktreePath: string | null; branch: string | null; cleanStart: CleanStart | null; carried: boolean }> {
    const inPlace = async () => ({ worktreePath: null, branch: isGitRepo(p.workspaceRoot) ? await currentBranch(p.workspaceRoot) : null, cleanStart: null, carried: false });
    // A local project is one directory and every thread of it works there.
    // That is the whole of what the reader asked for: a place to keep files
    // and come back to them, not a change to land. The test is the kind and
    // never `isGitRepo`, so a reader who runs `git init` in that directory
    // keeps the project they made rather than silently getting a worktree
    // per thread and a workspace that is empty from every one of them.
    if (p.kind === "local") return inPlace();
    if (!isGitRepo(p.workspaceRoot)) {
      if (p.kind === "clone") throw new EngineError("git", `${p.workspaceRoot} is not a repository; the bare clone was deleted`);
      return inPlace();
    }
    const path = worktreePath(p, name);
    // A review thread works *on the branch under review*, because the code it
    // reads has to be the code on the pull request. The branch name is still
    // its own: git refuses to check out a branch a second worktree already
    // holds, and the author's worktree holds that one.
    if (review) {
      if (!(await fetchBranch(p.workspaceRoot, review))) throw new EngineError("git", `could not fetch origin/${review} to review it`);
      const wt = await createWorktree(p.workspaceRoot, name, `origin/${review}`, path);
      if ("error" in wt) throw new EngineError("git", `could not create a worktree from origin/${review}: ${wt.error}`);
      const tracked = await trackBranch(wt.path, review);
      if ("error" in tracked) throw new EngineError("git", `could not follow origin/${review} from the review worktree: ${tracked.error}`);
      return { worktreePath: wt.path, branch: wt.branch, cleanStart: null, carried: false };
    }
    if (carry?.startsWith("covey/") && (await fetchBranch(p.workspaceRoot, carry))) {
      const wt = await createWorktree(p.workspaceRoot, name, `origin/${carry}`, path, carry);
      if ("error" in wt) throw new EngineError("git", `could not create worktree from origin/${carry}: ${wt.error}`);
      return { worktreePath: wt.path, branch: wt.branch, cleanStart: null, carried: true };
    }
    const cleanStart = await cleanStartBase(p.workspaceRoot, p.baseBranch);
    if (!cleanStart) {
      if (p.baseBranch) throw new EngineError("git", `no branch origin/${p.baseBranch} to branch from; the project's base branch is gone from the remote`);
      if (p.kind === "clone") throw new EngineError("git", "no default branch (origin/HEAD, main or master) to branch from");
      return inPlace();
    }
    // A failed worktree is reported, never silently downgraded to the shared
    // checkout: the whole point of a worktree is isolation.
    const wt = await createWorktree(p.workspaceRoot, name, cleanStart.ref, path);
    if ("error" in wt) throw new EngineError("git", `could not create worktree from ${cleanStart.ref}: ${wt.error}`);
    return { worktreePath: wt.path, branch: wt.branch, cleanStart, carried: false };
  }

  /**
   * Give every thread of a project that has just become a repository a
   * worktree of its own, and say in each what happened (`project.makeGit`).
   *
   * Three rules, and each is one a reader would otherwise find with their
   * fingers.
   *
   * **A busy thread keeps the directory it is in, and so does an archived
   * one.** A running turn, an approval that waits, a background task: moving
   * the files under any of them is the one thing an upgrade must not do. An
   * archived thread is the other side of the same coin — a local project's
   * threads are conversations rather than changes, so a notes project chatted
   * in for a month has thirty of them, and thirty checkouts and thirty
   * branches for conversations nobody will push is a cost with nothing behind
   * it. Both keep the directory, and in both cases the path has to be written
   * down: `worktreePath` was `null`, which reads as the project's root, and
   * that root has just become the bare clone, so a thread left `null` would
   * land *inside* `repo.git` the next time the reader wrote to it.
   *
   * **A thread takes its file store with it.** The pictures a reader was
   * shown, and the files they dropped, live under the directory the thread
   * worked in. The `/file` route reads them from the thread's cwd, so a store
   * left behind is every picture of that project gone.
   *
   * **A worktree that cannot be made costs that thread and no other.** The
   * project row is already written; a throw here would leave the project a
   * clone with some of its threads unmoved and nothing to say which. So each
   * thread falls back to the old directory with a warning naming the reason.
   */
  private async moveThreadsIntoWorktrees(p: Project, was: string, kept: boolean): Promise<void> {
    // Where the files stayed, said once and the same way in every note.
    const left = kept
      ? `The files in ${was} stayed there: another machine's directory became the repository.`
      : `What was in ${was} is the repository's first commit, and the directory itself is still there.`;
    for (const t of this.db.listThreads().filter((x) => x.projectId === p.id && !x.movedTo && x.worktreePath === null)) {
      // The pair `archiveWhenIdle` asks, for the same reason: the turn on the
      // row, because a turn runs whether or not a session is live, and the
      // live session, because a background task and an approval that waits
      // outlive a turn.
      const working = t.latestTurn?.state === "running" || this.sessionBusy(t.id);
      if (working || t.archivedAt) {
        this.mutateThread(t.id, (x) => { x.worktreePath = was; });
        const why = working
          ? `This thread was working, so it keeps ${was} as its directory and gets no branch of its own.`
          : `This thread was archived, so it keeps ${was} as its directory and gets no branch of its own.`;
        this.note(t.id, working ? "warning" : "info", `${p.title} is now a git repository (${p.repositoryIdentity}). ${why} ${left} Start a new thread in the project for a worktree on a branch, with the pull request loop.`);
        continue;
      }
      const tree = await this.newWorktree(p, t.id.slice(0, 8), null).catch((e: any) => ({ error: e?.message ?? String(e) }) as const);
      if ("error" in tree || !tree.worktreePath) {
        this.mutateThread(t.id, (x) => { x.worktreePath = was; });
        this.note(t.id, "warning", `${p.title} is now a git repository (${p.repositoryIdentity}), but this thread could not be given a worktree: ${"error" in tree ? tree.error : "no worktree was made"}. It keeps ${was} as its directory. ${left}`);
        continue;
      }
      // The store moves before the thread does, so a `/file` request that
      // arrives between the two reads the old cwd and still finds the file.
      const from = threadFilesDir(was, t.id);
      if (existsSync(from)) {
        try {
          mkdirSync(threadFilesDir(tree.worktreePath, t.id), { recursive: true });
          cpSync(from, threadFilesDir(tree.worktreePath, t.id), { recursive: true });
        } catch (e: any) {
          this.note(t.id, "warning", `Could not bring this thread's files to its new worktree: ${e?.message ?? e}. They are still in ${from}.`);
        }
      }
      this.mutateThread(t.id, (x) => { x.worktreePath = tree.worktreePath; x.branch = tree.branch; });
      // The session's working directory is fixed when its process starts, so
      // one that is still live would go on writing into the old directory.
      this.dropSession(t.id);
      this.note(t.id, "info", `${p.title} is now a git repository (${p.repositoryIdentity}). This thread works in ${tree.worktreePath}, on branch ${tree.branch}, so it can open a pull request. ${left}`);
    }
  }

  /**
   * Show files in a thread's conversation (#160).
   *
   * `covey show shot.png` reaches here. The files are copied into the thread's
   * file store and one note carries them, so every client that reads the
   * thread can load them from this machine's `/file` route — the phone paints
   * them inline, and the TUI links them into a browser.
   *
   * The paths name files on this machine, which is why `server.ts` answers
   * this on a loopback connection only. Nothing goes to GitHub and nothing is
   * shown to the model: the agent made these and has already seen them.
   */
  showFiles(p: { threadId: string; text?: string; files: ShownFile[] }): { files: { name: string; path: string }[] } {
    const t = this.db.getThread(p.threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    const files = storeShownFiles(this.threadCwd(t), t.id, p.files);
    const now = new Date().toISOString();
    this.persistItem({
      id: `note:${randomUUID()}`, threadId: t.id, turnId: null, seq: 0, createdAt: now, updatedAt: now,
      kind: "note", tone: "info", text: p.text?.trim() ?? "", files,
    });
    return { files: files.map(({ name, path }) => ({ name, path })) };
  }

  /**
   * Where a thread keeps the files that were dropped on it, or null when this
   * daemon holds no such thread. The `/file` route reads it, so the page can
   * show an image somebody attached (#135).
   */
  threadFilesRoot(threadId: string): string | null {
    const t = this.db.getThread(threadId);
    return t ? threadFilesDir(this.threadCwd(t), t.id) : null;
  }

  /**
   * Where a file a client is about to upload will land, or null when this
   * daemon holds no such thread. The `POST /upload` route reads it, so a file
   * too big for the `turn.send` frame still reaches the thread.
   *
   * The path is reserved before the bytes arrive, because the route streams to
   * it — and reserved in the one store, so the attachment that follows names a
   * path `materialiseAttachments` will accept.
   */
  threadUploadPath(threadId: string, name: string): string | null {
    const t = this.db.getThread(threadId);
    return t ? reserveUploadPath(this.threadCwd(t), t.id, name) : null;
  }

  /**
   * A path a client asks the `/file` route for, with the values of this
   * thread's secrets put back into it.
   *
   * An item covey wrote before `keepFilePaths` carries `[secret NAME]` where a
   * directory of the path stood, so the one route to those bytes refused them.
   * That named form is the only one there is anything to put back into: a
   * marker covey writes now names no secret, and needs none — the path of a
   * file in the store is kept whole, and a path outside it is refused.
   * The caller still resolves the answer against the thread's own store, which
   * is the boundary that was there before this and is unmoved by it. A path
   * with no marker in it comes back as it went in.
   */
  threadFilePath(threadId: string, path: string): string {
    // Every path written since `keepFilePaths` holds no marker, and a seeking
    // player asks this route once per range, so the common answer costs a
    // string search and not a row of the database.
    if (!path.includes("[secret ")) return path;
    const t = this.db.getThread(threadId);
    if (!t) return path;
    const back = unredactor(threadEnv(this.db, t.projectId, t.id));
    return back ? back(path) : path;
  }

  /**
   * True when `path` names a file in this thread's own store: the one test the
   * `/file` route makes, asked here so that a path covey keeps whole is a path
   * a client can open, and nothing else is kept.
   */
  private inThreadStore(threadId: string, path: string): boolean {
    const root = this.threadFilesRoot(threadId);
    return root !== null && threadFileTarget(root, path) !== null;
  }

  /** Where a thread's session runs, and therefore where its dropped files go.
   *  The same choice `startSession` makes, so `.covey/threads/<id>/files` is a
   *  path the agent can use as it stands. */
  private threadCwd(t: Thread): string {
    return t.worktreePath ?? this.db.getProject(t.projectId)?.workspaceRoot ?? dataDir();
  }

  /** Where a thread's git lives right now: its worktree while that exists (an
   *  archived thread's does not), else the project checkout — the same repo,
   *  sharing the same refs, so checkpoints read the same from either. */
  private gitCwd(t: Thread, p: Project): string {
    return t.worktreePath && existsSync(t.worktreePath) ? t.worktreePath : p.workspaceRoot;
  }

  /**
   * Stop what the thread's tool calls left running, and record it on the row
   * and in the transcript. The note comes before the worktree note, in the
   * order the archive did the two things.
   */
  private async stopThreadProcesses(threadId: string, procs: ThreadProcess[], did: "Archived" | "Moved" = "Archived"): Promise<void> {
    // A `!` command is the reader's, so `findThreadProcesses` misses it: its
    // environment carries no thread id. It goes for the same reason the rest do.
    this.endShellRuns([threadId]);
    if (!procs.length) return;
    await stopProcesses(procs);
    // A command line holds what the shell expanded, so a secret's value can
    // stand in it, and the row goes to every client as it is.
    const labels = this.redact(threadId, processLabels(procs));
    this.opts.log?.(`${did.toLowerCase()} thread=${threadId.slice(0, 8)} stopped ${procs.length} process(es): ${labels.join(" | ")}`);
    const t = this.db.getThread(threadId);
    if (!t || !labels.length) return;
    if (did === "Archived") { t.stoppedProcesses = labels; this.db.putThread(t); }
    this.note(threadId, "info", stoppedNote(labels, did));
  }

  /** Remove an archived thread's worktree, and record in its transcript what
   *  became of it — including the case where git kept it because of work in it. */
  private async releaseWorktree(t: Thread, did: "Archived" | "Moved" = "Archived"): Promise<void> {
    const p = this.db.getProject(t.projectId);
    if (!p || !t.worktreePath || !existsSync(t.worktreePath)) return;
    // The shell stands in the directory that is about to go, so it goes first.
    // Left running it would be a shell in a path that no longer exists, where
    // every command fails with the same unhelpful line.
    this.closeTerminalsOf([t.id]);
    const r = await removeWorktree(p.workspaceRoot, t.worktreePath);
    const now = new Date().toISOString();
    this.persistItem({
      id: `note:${randomUUID()}`, threadId: t.id, turnId: null, seq: 0, createdAt: now, updatedAt: now, kind: "note",
      tone: "error" in r ? "warning" : "info",
      text: "error" in r
        ? `${did}, but the worktree stays: ${r.error.replace(/^fatal: /, "")}`
        : `${did} · removed the worktree ${t.worktreePath}` + (t.branch ? `, kept the branch ${t.branch}` : ""),
    });
  }

  /** Writing to an archived thread brings its worktree back at the same path,
   *  on the branch it had, so the turn runs where every earlier one did. */
  private async reviveWorktree(t: Thread, p: Project): Promise<void> {
    if (!t.worktreePath || existsSync(t.worktreePath)) return;
    if (!t.branch) throw new EngineError("git", `worktree ${t.worktreePath} is gone, and the thread has no branch to restore it from`);
    const r = await restoreWorktree(p.workspaceRoot, t.worktreePath, t.branch);
    if ("error" in r) throw new EngineError("git", `could not restore worktree ${t.worktreePath} from ${t.branch}: ${r.error}`);
    this.persistItem({
      id: `note:${randomUUID()}`, threadId: t.id, turnId: null, seq: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      kind: "note", tone: "info", text: `Restored the worktree ${t.worktreePath} from ${t.branch}`,
    });
  }

  // ---- sessions -------------------------------------------------------------

  private ensureSession(t: Thread): Promise<AgentSession> {
    const live = this.sessions.get(t.id);
    if (live?.running && !this.tokenSpent(t.id)) { this.touch(t.id); return Promise.resolve(live); }
    // A start waits on the credentials, and a second message in that time
    // must not start a second process for the same thread.
    let starting = this.starting.get(t.id);
    if (!starting) {
      starting = this.startSession(t, live).finally(() => this.starting.delete(t.id));
      this.starting.set(t.id, starting);
    }
    return starting;
  }

  /**
   * The plugins of a session: covey's own skill with the note that points at
   * it, and the skills of every approved extension in the session's scope
   * (#248). An extension needs no note, and an agent that takes no plugin gets
   * none of them. A suspended extension gives nothing, and the thread is told
   * which file changed, once for each change.
   */
  private sessionPlugins(t: Thread, p: Project, takesPlugins: boolean, shared: SharedFolder[]): { plugins?: string[]; systemPromptAppend?: string } {
    const own = this.opts.plugins ?? [];
    const preamble = [this.preambleOf(p), ...(shared.length ? [sharedNote(shared)] : [])].join("\n\n");
    if (!takesPlugins) return own.length ? { systemPromptAppend: preambleWithoutPlugin(preamble, own) } : {};
    const ext = this.extensions.useExtensions(p, fleetOf(this.machine.settings.fleet), t.id);
    for (const s of ext.suspended) if (s.once) this.note(t.id, "warning", s.text);
    const plugins = [...own, ...ext.plugins];
    return { ...(plugins.length ? { plugins } : {}), ...(own.length ? { systemPromptAppend: preamble } : {}) };
  }

  /** The note a session of `p` starts with. A fleet chat and a project chat are told what they are about. */
  private preambleOf(p: Project): string {
    return preambleFor(p, this.forgeKindOf(p), { fleet: fleetOf(this.machine.settings.fleet), project: p.chatOf ? this.db.getProject(p.chatOf) : null });
  }

  /**
   * The shared folders of a thread. A disk that refuses to make them costs
   * the folders and never the session or the shell.
   */
  private sharedFor(projectId: string): SharedFolder[] {
    try {
      return this.shared.forProject({ id: projectId });
    } catch (e) {
      this.opts.log?.(`shared folders are not available: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }

  private async startSession(t: Thread, live: AgentSession | undefined): Promise<AgentSession> {
    // A session that stopped answering still owns a subprocess until somebody
    // aborts it. Replacing it without that leaves a process no map names.
    if (live?.running) this.release(t.id, "token spent", EXPIRED_NOTE);
    else if (live) this.dropSession(t.id);
    const p = this.db.getProject(t.projectId);
    if (!p) throw new EngineError("not_found", "project not found");
    const backend = this.backendFor(t);
    const caps = backend.capabilities;
    const hasTranscript = caps.resume && this.db.loadTranscript(t.id, t.sessionId, "") !== null;
    // The token the new process will copy has to be one the API takes. This
    // waits on Claude Code when it is not, and throws when it cannot be.
    const expiry = await this.freshenCredentials(t.id);
    // Say where the wait comes from before the wait starts, so a slow first
    // turn reads as a resume rather than as a thread that hangs.
    if (this.released.delete(t.id) && hasTranscript) {
      this.note(t.id, "info", `Resumed this thread's ${backend.name === "claude" ? "Claude" : backend.name} session. The session was released while the thread was idle, so this first reply is slower.`);
    }
    // The project's environment with the thread's own on top. Read here, at
    // the start, so it is the environment of every tool call the session makes.
    const secrets = threadEnv(this.db, p.id, t.id);
    const shared = this.sharedFor(p.id);
    const session = backend.create(
      {
        threadId: t.id, sessionId: t.sessionId, projectId: p.id, cwd: t.worktreePath ?? p.workspaceRoot,
        model: this.sessionModel(t, caps), permissionMode: t.permissionMode, permissionModeExplicit: t.permissionModeExplicit ?? false,
        streaming: t.streaming ?? false,
        resume: hasTranscript, redact: (value) => this.redact(t.id, value),
        ...(Object.keys(secrets).length ? { secrets } : {}),
        // The skill and the note that points at it, together or not at all: a
        // note that names a skill the session cannot load is worse than none.
        // An agent that takes no plugin gets the note with the skill's file
        // named in it, which any agent with a shell can read (#250).
        ...this.sessionPlugins(t, p, caps.plugins, shared),
        ...(shared.length ? { sharedFolders: shared } : {}),
        // The admin tier goes to a chat and to nothing else (#247), with that chat's own key.
        ...(isChatProject(p) ? { adminKey: chatKey(this.adminKey, p.id) } : {}),
      },
      this.sinkFor(t.id),
    );
    this.sessions.set(t.id, session);
    this.sessionStartedAt.set(t.id, this.now());
    if (hasTranscript && expiry !== null) this.sessionExpiry.set(t.id, expiry);
    this.touch(t.id);
    session.start();
    this.opts.log?.(`session started thread=${t.id.slice(0, 8)} backend=${backend.name} resume=${hasTranscript} live=${this.sessions.size}/${this.liveSessionLimit()}`);
    // The new session is the most recent, so the budget never takes the one
    // the user is about to talk to.
    this.enforceBudget();
    return session;
  }

  // ---- releasing an idle session -------------------------------------------

  /**
   * How many Claude sessions this daemon holds, and what it allows.
   *
   * `/health` reports both, so "how many session processes should this machine
   * have" has an answer to compare a process list against.
   */
  sessionCensus(): { live: number; limit: number; idleMinutes: number } {
    return { live: this.sessions.size, limit: this.liveSessionLimit(), idleMinutes: this.idleLimitMinutes() };
  }

  /** This session is of use right now; the idle sweep counts from here. */
  private touch(threadId: string) {
    if (this.sessions.has(threadId)) this.touchedAt.set(threadId, this.now());
  }

  /** Stop a session and forget it. The abort kills the subprocess. */
  private dropSession(threadId: string) {
    this.sessions.get(threadId)?.stop();
    this.sessions.delete(threadId);
    this.touchedAt.delete(threadId);
    this.sessionStartedAt.delete(threadId);
    this.sessionExpiry.delete(threadId);
    this.released.delete(threadId);
  }

  /** Minutes of idleness this machine allows; `0` keeps sessions for ever. */
  private idleLimitMinutes(): number {
    const v = this.machine.settings.sessionIdleMinutes;
    return v === null || v === undefined ? DEFAULT_SESSION_IDLE_MINUTES : Math.max(0, Math.floor(v));
  }

  /** How many sessions this machine keeps live at one time. */
  private liveSessionLimit(): number {
    const v = this.machine.settings.maxLiveSessions;
    return v === null || v === undefined ? defaultLiveSessionLimit() : Math.max(1, Math.floor(v));
  }

  /**
   * Restate the resolved limits on `MachineInfo`, so a control panel can print
   * the number behind the word "default". Mutates `machine` in place, the way
   * the settings themselves do: it is the same object the server hands to every
   * `hello`, so a client connecting next reads the new figures.
   */
  /**
   * Restate the extensions on `MachineInfo`, so a client can compare the revs
   * of the machines of a fleet. Runs after every change to the set, to its
   * approval, and to a machine secret (which can suspend one).
   */
  private publishExtensions(emit = true) {
    this.machine.extensions = this.extensions.list().map((e) => ({ name: e.name, scope: e.scope, rev: e.rev, hash: e.hash, state: e.state, ...(e.owner ? { owner: e.owner } : {}), ...(e.sources ? { sources: e.sources.map((x) => x.id) } : {}), ...(e.references ? { references: e.references } : {}), ...(e.actions ? { actions: e.actions } : {}) }));
    if (emit) this.emitShell({ kind: "machine.updated", machine: this.machine });
    if (emit) this.resendLinks();
    this.publishPanels();
  }

  private publishSessionBudget() {
    this.machine.sessionBudget = {
      idleMinutes: this.idleLimitMinutes(),
      liveLimit: this.liveSessionLimit(),
      sessionMemoryBytes: SESSION_MEMORY_BYTES,
    };
  }

  /**
   * Whether the session owes anybody anything. A thread that waits on an
   * approval or a question is idle by status and must not be reaped: the user
   * reads the request, and the answer needs the same process.
   */
  private sessionBusy(threadId: string): boolean {
    const s = this.sessions.get(threadId);
    if (!s) return false;
    if (s.busy) return true;
    // A queued turn needs no rule of its own: it starts the moment the running
    // one ends, and the running one holds the session. (A queue left over from
    // a daemon restart drains only when the user writes again, so a rule on the
    // queue alone would pin such a thread's session for ever.)
    const t = this.db.getThread(threadId);
    if (!t) return false;
    return t.latestTurn?.state === "running" || t.pendingApprovals > 0
      || t.status === "running" || t.status === "starting" || t.status === "waiting";
  }

  /**
   * Stop the sessions nobody needs, and say so in the threads that lose one.
   *
   * Two rules, in order: a session idle beyond the machine's limit goes, and
   * then, while more sessions are live than the budget allows, the least
   * recently used ones go. A busy session never goes, under either rule — the
   * budget is a target, not a promise, because a machine may have more turns
   * in flight than its memory would like.
   *
   * @returns the threads whose session it released.
   */
  sweepSessions(): string[] {
    const released: string[] = [];
    const limit = this.idleLimitMinutes();
    if (limit > 0) {
      const now = this.now();
      for (const threadId of [...this.sessions.keys()]) {
        const idleMs = now - (this.touchedAt.get(threadId) ?? now);
        if (idleMs < limit * 60_000) continue;
        if (this.sessionBusy(threadId)) continue;
        const minutes = Math.round(idleMs / 60_000);
        this.release(threadId, `idle for ${minutes} minute${minutes === 1 ? "" : "s"}`,
          `Released this thread's Claude session after ${minutes} minute${minutes === 1 ? "" : "s"} idle, to give its memory back to the machine.`);
        released.push(threadId);
      }
    }
    return [...released, ...this.enforceBudget()];
  }

  /** Release the least recently used sessions until the budget is met. */
  private enforceBudget(): string[] {
    const max = this.liveSessionLimit();
    let over = this.sessions.size - max;
    if (over <= 0) return [];
    const released: string[] = [];
    const oldestFirst = [...this.sessions.keys()]
      .filter((id) => !this.sessionBusy(id))
      .sort((a, b) => (this.touchedAt.get(a) ?? 0) - (this.touchedAt.get(b) ?? 0));
    for (const threadId of oldestFirst) {
      if (over <= 0) break;
      this.release(threadId, `over the limit of ${max} live sessions`,
        `Released this thread's Claude session: this machine keeps ${max} session${max === 1 ? "" : "s"} live, and other threads worked more recently.`);
      released.push(threadId);
      over--;
    }
    return released;
  }

  /** Stop one session, write the reason in its thread, and log it. */
  private release(threadId: string, why: string, text: string) {
    this.dropSession(threadId);
    this.released.add(threadId);
    this.note(threadId, "info", `${text} The next message starts a new process and resumes the transcript, so nothing is lost — that first reply takes a second or so longer.`);
    this.opts.log?.(`session released thread=${threadId.slice(0, 8)} reason=${why} live=${this.sessions.size}/${this.liveSessionLimit()}`);
  }

  // ---- credentials ----------------------------------------------------------

  /**
   * Look for a token rotation, and stop the sessions it left holding a dead
   * token — before a user types into one of them.
   *
   * This runs on the sweep timer. The first read only records: a daemon that
   * has just started has no stale session to cycle. A store this daemon cannot
   * read gives `null`, and then the watch does nothing at all; `onAuthFailure`
   * is what catches the fault on a machine like that.
   *
   * @returns the threads whose session it stopped.
   */
  async checkCredentials(): Promise<string[]> {
    const expired = this.releaseExpired();
    const cycled = await this.watchRotation();
    return [...expired, ...cycled];
  }

  /** The stamp watch on its own: a rotation somebody else made, and the
   *  sessions it left holding a token the server has revoked. */
  private async watchRotation(): Promise<string[]> {
    // A refresh of covey's own rotates the token too, and the stamp it leaves
    // is recorded when it lands. To read the store in the middle of one is to
    // read covey's own rotation as somebody else's.
    if (this.refreshing || !this.backend.capabilities.credentials) return [];
    const stamp = await (this.opts.credentialStamp ?? credentialStamp)().catch(() => null);
    if (!stamp) return [];
    const seen = this.credStamp;
    this.credStamp = stamp;
    if (seen === null || seen === stamp) return [];
    const cycled = this.cycleSessions(null, "Your Claude credentials changed while this session was live, so the token it holds no longer works.");
    if (cycled.length) this.opts.log?.(`credentials rotated: cycled ${cycled.length} session${cycled.length === 1 ? "" : "s"}`);
    return cycled;
  }

  /**
   * Stop every idle session whose copied token is spent, before a user types
   * into one. Such a session cannot refresh, so its next request fails
   * whatever the store holds; a busy one is left to fail on its own and land
   * in `onAuthFailure`, which restarts its work.
   */
  private releaseExpired(): string[] {
    const released: string[] = [];
    for (const threadId of [...this.sessions.keys()]) {
      if (!this.tokenSpent(threadId) || this.sessionBusy(threadId)) continue;
      this.release(threadId, "token spent", EXPIRED_NOTE);
      released.push(threadId);
    }
    return released;
  }

  /**
   * Is this session's copy of the token spent?
   *
   * Only a resumed session has an entry, because only a resumed session holds
   * a token it cannot replace. The last `EXPIRY_MARGIN_MS` of that token
   * counts as gone: what is left is too little to answer a turn with, and it
   * is the window in which Claude Code refreshes the store, so the process
   * that takes this one's place starts on a whole token rather than on the
   * end of this one.
   */
  private tokenSpent(threadId: string): boolean {
    const at = this.sessionExpiry.get(threadId);
    return at !== undefined && this.now() + EXPIRY_MARGIN_MS >= at;
  }

  /**
   * See that the store holds a token the next session can use, and say when
   * it expires.
   *
   * Claude Code refreshes when the token is expired or within the margin of
   * it, and when a session that read the store as it is now failed on the
   * credentials. It refreshes at no other time: a refresh revokes what every
   * live session holds, so an early one would be the fault itself. One
   * refresh serves every thread that waits on it.
   *
   * A refresh that fails on the credentials is a dead refresh token, which
   * only `claude auth login` mends; the note says so and the throw stops the
   * turn, because a process started now would fail the same way. Any other
   * failure is a fault of the network or the model, and the session starts
   * anyway: Claude Code saves a refreshed pair before it asks the model, so
   * the store may well be fresh, and a token that is not fails on its own.
   */
  private async freshenCredentials(threadId: string): Promise<number | null> {
    if (!this.capsOf(threadId).credentials) return null;
    let expiry = await this.readExpiry();
    const due = this.credStale || (expiry !== null && expiry - this.now() <= EXPIRY_MARGIN_MS);
    if (!due) return expiry;
    if (!this.opts.refreshCredentials) return expiry;
    try {
      await this.refreshStore();
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      this.opts.log?.(`credential refresh failed: ${msg.slice(0, 200)}`);
      if (this.isAuthRefusal(threadId, msg)) {
        this.note(threadId, "warning", `Covey could not refresh the credentials: ${msg} Run "claude auth login" in a terminal on this machine, then send a message.`);
        throw new EngineError("auth", "Claude Code could not refresh its credentials on this machine");
      }
      this.note(threadId, "warning", `Covey could not refresh the credentials: ${msg} The session starts on the store as it is.`);
    }
    expiry = await this.readExpiry();
    return expiry;
  }

  /**
   * One refresh at a time, whoever asked: ten threads that fail together all
   * wait on the same one.
   *
   * The new stamp is read here, inside the promise, because a refresh *is* a
   * rotation and `watchRotation` must not take covey's own for somebody
   * else's. Read it anywhere but here and the watch cycles the sessions that
   * hold the new token — measured on 2026-09-24, where covey refreshed the
   * store to start a session, and seventeen seconds later stopped that very
   * session, mid-answer, as stale (#151). The read is inside the promise, so
   * `this.refreshing` still stands while it runs and the watch waits for it.
   */
  private refreshStore(): Promise<void> {
    return this.refreshing ??= this.opts.refreshCredentials!().then(
      async () => {
        this.credStale = false;
        this.credRefreshedAt = this.now();
        this.credStamp = await (this.opts.credentialStamp ?? credentialStamp)().catch(() => null) ?? this.credStamp;
        this.opts.log?.("credentials refreshed");
      },
    ).finally(() => { this.refreshing = null; });
  }

  private async readExpiry(): Promise<number | null> {
    return this.opts.credentialExpiry ? await this.opts.credentialExpiry().catch(() => null) : null;
  }

  /**
   * Stop every session that is free to go, because what they hold is what just
   * failed. A busy session stays: it owes somebody an answer, and to kill a
   * turn in flight costs more than the failure it saves. If that turn's token
   * is dead the turn fails on its own, and lands in `onAuthFailure`.
   */
  private cycleSessions(except: string | null, why: string): string[] {
    const cycled: string[] = [];
    for (const threadId of [...this.sessions.keys()]) {
      if (threadId === except || this.sessionBusy(threadId) || !this.capsOf(threadId).credentials) continue;
      this.release(threadId, "credentials changed", why);
      cycled.push(threadId);
    }
    return cycled;
  }

  /**
   * A turn died on the credentials rather than on the work.
   *
   * The dead token lives in the subprocess memory and nothing can replace it
   * there: an SDK session has no terminal for `/login`, so every later message
   * to that process fails the same way — which is what a thread looks like
   * when a `ping` answers `401 OAuth access token has been revoked`. So the
   * process goes, and the next one reads whatever the store holds now. Its
   * siblings hold the same token, so they go too.
   *
   * Then the work restarts itself, once. A second restart would be a thread
   * that talks to itself while the credentials stay broken, so the second
   * failure is a note that names the command which fixes it.
   */
  private onAuthFailure(threadId: string, turnId: string | null, error: string) {
    const state = this.authRetry.get(threadId);
    // One failure reaches this twice — the turn's result and the session's
    // status both carry it — and the user needs to read it once.
    if (state === "scheduled" || state === "told") return;
    // A process that started before the last refresh held the old token, and
    // its failure says nothing about the store as it is now.
    const stale = (this.sessionStartedAt.get(threadId) ?? 0) >= this.credRefreshedAt;
    if (stale) this.credStale = true;
    this.dropSession(threadId);
    const cycled = this.cycleSessions(threadId, "Another thread's session could not authenticate, and this one holds the same credentials.");
    this.opts.log?.(`auth failure thread=${threadId.slice(0, 8)} restart=${state !== "spent"} refresh=${stale} cycled=${cycled.length} error=${error.slice(0, 120)}`);
    if (state === "spent") {
      this.authRetry.set(threadId, "told");
      this.note(threadId, "warning", `This thread could not authenticate twice in a row: ${error} Covey stopped the session and stops here. Run "claude auth login" in a terminal on this machine, then send a message.`);
      return;
    }
    if ((this.queues.get(threadId)?.length ?? 0) > 0) {
      this.note(threadId, "warning", `This thread's session could not authenticate: ${error} Covey stopped it. The next message in the queue starts a new session on refreshed credentials.`);
      return;
    }
    this.note(threadId, "warning", `This thread's session could not authenticate: ${error} Covey stopped it, refreshes the credentials, and starts a new session that goes on with the work.`);
    this.authRetry.set(threadId, "scheduled");
    const timer = setTimeout(() => {
      this.retryTimers.delete(threadId);
      this.authRetry.set(threadId, "spent");
      void this.restartWork(threadId, turnId);
    }, 0);
    timer.unref?.();
    this.retryTimers.set(threadId, timer);
  }

  /** A thread that is gone restarts nothing. */
  private forgetAuthFailure(threadId: string) {
    const timer = this.retryTimers.get(threadId);
    if (timer) { clearTimeout(timer); this.retryTimers.delete(threadId); }
    this.authRetry.delete(threadId);
  }

  /**
   * Send the failed work to a new session, unless the thread found other work
   * in the meantime.
   *
   * Two failures end here and they differ only in the sentence a part-done
   * turn is carried on with: the credentials, which covey has just refreshed,
   * and the plan's usage limit, which has just reset.
   *
   * The three answers are three different things to a caller, and telling them
   * apart is the whole point of returning one. `stood down` is a thread that
   * has already found its way back to the model, so the caller owes it
   * nothing. `nothing` is covey holding a turn it cannot repeat, which is a
   * sentence the reader is owed: the record says covey would come back, and
   * that has stopped being true.
   */
  private async restartWork(threadId: string, turnId: string | null, why: "auth" | "limit" = "auth"): Promise<"sent" | "nothing" | "stood down"> {
    const t = this.db.getThread(threadId);
    if (!t || t.movedTo || t.latestTurn?.state === "running") return "stood down";
    if ((this.queues.get(threadId)?.length ?? 0) > 0) return "stood down";
    const said = this.restartText(threadId, turnId, why, why === "limit" ? t.usageLimit?.message ?? null : null);
    if (!said) return "nothing";
    const trouble = why === "auth" ? "the authentication error" : "the usage limit";
    await this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId, turnId: randomUUID(), text: said.text, ...(said.system ? { system: true } : {}) })
      // A refresh that failed has already said so, and named the command.
      .catch((e: any) => { if (e?.code !== "auth") this.note(threadId, "warning", `Could not start a new session after ${trouble}: ${e?.message ?? String(e)}`); });
    return "sent";
  }

  /**
   * What to say to the new session, and whose words they are.
   *
   * A turn that had already written something carries on, because the
   * transcript holds that work and the model can read it — covey's own
   * sentence, so `system` marks it. A turn that died before its first word is
   * sent again instead: "go on" means nothing to a model that never started,
   * and what goes back is the reader's own message, which covey must not
   * dress up as its own.
   */
  private restartText(threadId: string, turnId: string | null, why: "auth" | "limit", refusal: string | null = null): { text: string; system: boolean } | null {
    if (!turnId) return null;
    // `refusal` is the one thing the turn wrote that does not count as work.
    // Claude Code reports a usage limit twice, as an assistant message and
    // again as the error result, so without this every refused turn looks
    // like one that had started — and "go on from where you stopped" to a
    // model that never began is a turn spent working out that it never began.
    const started = this.db.sql.prepare(
      "SELECT 1 FROM items WHERE thread_id = ? AND json_extract(json,'$.turnId') = ? AND json_extract(json,'$.kind') IN ('assistant','thinking','tool')"
      + " AND COALESCE(json_extract(json,'$.text'), '') <> ? LIMIT 1",
    ).get(threadId, turnId, refusal ?? "");
    if (started) {
      const stopped = why === "auth"
        ? "Your last session could not authenticate and stopped part way through that turn."
        : "Your last session stopped part way through that turn because the account had reached its usage limit. The limit has reset.";
      return { text: `${stopped} This is a new session on the same transcript. Go on from the point where it stopped.`, system: true };
    }
    const item = this.db.getItem(`u:${turnId}`);
    // Text alone: the CLI already mirrored the attachments of that message
    // into the transcript, and the new session reads them from there.
    return item && item.kind === "user" ? { text: item.text, system: item.system === true } : null;
  }

  // ---- the plan's usage limit ----------------------------------------------

  /**
   * A turn died because the account ran out of its plan's usage.
   *
   * This is not a turn that failed. The work is sound, nothing on the machine
   * is broken, and the one thing that mends it is time — so covey writes the
   * wait on the row and sends the work again when the limit resets, rather
   * than leaving a reader to come back hours later and type the message a
   * second time on every thread that had been running.
   *
   * The session goes first, as it does on an authentication failure: the
   * process is in the middle of a turn the API refused, and holding 250 MB
   * through five hours of waiting would be the limit costing the machine
   * twice.
   *
   * It mutates the thread and does **not** write it: both callers emit the row
   * themselves, and the record has to ride on the same emission that carries
   * the failed turn. A client reads a turn going to `error` as the bell
   * (`threadNews`), and a bell for a thread covey is coming back to is the one
   * thing this whole feature exists to stop.
   *
   * @returns true when a wait was armed.
   */
  private armUsageLimit(t: Thread, error: string): boolean {
    if (t.movedTo || t.archivedAt) return false;
    const existing = t.usageLimit ?? null;
    // One failure reaches this twice — the turn's result and the session's
    // status both carry it — and a thread must not wait twice for one limit.
    if (existing && !existing.firedAt) return false;
    this.dropSession(t.id);
    const nowMs = this.now();
    const round = (existing?.round ?? 0) + 1;
    // The sentence is the reader's only record of which limit it was, and it
    // rides on every snapshot of the thread, so it is bounded like a timer's
    // note rather than carrying a page of someone's stack trace.
    const message = error.trim().replace(/\s+/gu, " ").slice(0, 300);
    const known = this.limitResetsAt !== null && this.limitResetsAt > nowMs ? this.limitResetsAt : null;
    const plan = planUsageLimit({ message, nowMs, round, known });
    if (!plan) {
      // The chain is cleared rather than left to grow: the row needs a person
      // now, and a reader who comes back and writes has asked for a fresh set
      // of waits rather than for the one that just ran out.
      t.usageLimit = null;
      this.opts.log?.(`usage limit gave up thread=${t.id.slice(0, 8)} rounds=${USAGE_LIMIT_MAX_ROUNDS}`);
      this.note(t.id, "warning", `${withoutReset(message)} Covey waited for this limit ${USAGE_LIMIT_MAX_ROUNDS} times and the work is still refused, so it stops here. Write to the thread to try again.`);
      return false;
    }
    if (plan.resetsAt !== null) this.limitResetsAt = plan.resetsAt;
    const limit: ThreadUsageLimit = {
      message,
      turnId: t.latestTurn?.turnId ?? null,
      setAt: new Date(nowMs).toISOString(),
      dueAt: new Date(plan.dueAt).toISOString(),
      resetsAt: plan.resetsAt === null ? null : new Date(plan.resetsAt).toISOString(),
      firedAt: null,
      round,
    };
    t.usageLimit = limit;
    // The session is gone and the thread is waiting, which is what `idle`
    // says. It is written here rather than left as `error` because every mark
    // a client paints reads the status first: a row that said `error` for five
    // hours would be a red dot on a thread covey is coming back to, which is
    // the thing this feature exists to stop. `lastError` keeps the sentence.
    t.status = "idle";
    this.opts.log?.(`usage limit thread=${t.id.slice(0, 8)} round=${round} in=${limitLeftLabel(limit, nowMs)} read=${plan.resetsAt !== null}`);
    // Synchronous when its actions are: the note is on the row's frame, as before.
    this.emitQuietly([draft("limit.hit", t.id, { round, dueAt: limit.dueAt, resetsAt: limit.resetsAt })], { shared: { notes: () => [{ tone: "info", text: usageLimitNote(limit, nowMs) }] } satisfies Shared });
    return true;
  }

  /**
   * Send the work again on every thread whose limit has reset. The watch tick
   * calls this; a test calls it by hand and moves the clock between calls.
   *
   * The record is written down as fired *before* the turn goes, so a dispatch
   * that fails cannot be fired again by the next tick — `fireTimers`' rule,
   * and its reasons hold here too.
   *
   * @returns the threads it woke.
   */
  async fireLimits(): Promise<string[]> {
    const now = this.now();
    const ready = (t: Thread | null | undefined): t is Thread => {
      const limit = t?.usageLimit;
      if (!t || !limit || limit.firedAt || t.movedTo || t.archivedAt) return false;
      if (Date.parse(limit.dueAt) > now) return false;
      // A thread that is working has already found its way back to the model,
      // and one stopped on an approval is waiting on a person rather than on a
      // clock. A message queued behind this one is the reader's own and starts
      // a session of its own. In all three the wait stays armed and the next
      // tick looks again: nothing is lost.
      if ((this.queues.get(t.id)?.length ?? 0) > 0) return false;
      return !threadIsBusy(t);
    };
    const due = this.db.listThreads().filter(ready);
    // One at a time, not `Promise.all`: one account is one limit, so every
    // thread on this machine comes due in the same minute, and ten sessions of
    // 250 MB must not start together.
    const woke: string[] = [];
    for (const { id } of due) {
      // Read the row again and test it again, for `fireTimers`' reason: the
      // dispatch below revives a worktree and starts a session, so by the time
      // the second thread of a batch comes round its row is seconds old.
      const fresh = this.db.getThread(id);
      if (!ready(fresh)) continue;
      const limit: ThreadUsageLimit = { ...fresh.usageLimit!, firedAt: new Date(now).toISOString() };
      fresh.usageLimit = limit;
      this.putThreadAndEmit(fresh);
      woke.push(id);
      this.opts.log?.(`usage limit reset thread=${id.slice(0, 8)} round=${limit.round}`);
      const shared: Shared = { turn: () => ({ run: async () => { if (await this.restartWork(id, limit.turnId, "limit") === "nothing") this.strandedLimit(id, limit); } }) };
      await this.events.emit([draft("limit.reset", id, { round: limit.round })], { shared });
    }
    return woke;
  }

  /**
   * The limit reset and there was nothing to send.
   *
   * Covey holds a turn it cannot repeat. The commonest shape is the turn a
   * background task opened (#156): no message asked for the work, so there is
   * no user message to send again, and the refusal is the only thing the turn
   * wrote, so there is nothing to carry on from either. A record that names no
   * turn at all is the other, and it ends here rather than in a branch of its
   * own, because the two are one sentence to a reader.
   *
   * Two things are owed, and the note alone is not enough. The reader was told
   * hours ago that nothing was needed from them, so they have to be told that
   * has stopped being true — and the row has to *look* like it, which means
   * the `error` that `armUsageLimit` put aside while covey was still coming
   * back. Without this the thread is abandoned: the wait is fired, so no
   * client paints it as held, and `status` was `idle`, so none of them paints
   * it as failed either.
   */
  private strandedLimit(threadId: string, limit: ThreadUsageLimit) {
    this.opts.log?.(`usage limit stranded thread=${threadId.slice(0, 8)} round=${limit.round}`);
    // `withoutReset` for every note's reason, and this one most of all: the
    // reset has already passed, so the hour the refusal named is a moment gone.
    this.note(threadId, "warning", `${withoutReset(limit.message)} The limit has reset, but covey has no turn to send again — nothing a message asked for was left unfinished. Write to the thread to go on.`);
    const t = this.db.getThread(threadId);
    if (!t) return;
    t.status = "error";
    t.lastError = limit.message;
    this.putThreadAndEmit(t);
  }

  /** One line in a thread's timeline, from the daemon rather than the model. */
  private note(threadId: string, tone: "info" | "warning", text: string) {
    const now = new Date().toISOString();
    this.persistItem({ id: `note:${randomUUID()}`, threadId, turnId: null, seq: 0, createdAt: now, updatedAt: now, kind: "note", tone, text });
  }

  private sinkFor(threadId: string): SessionSink {
    return {
      now: () => new Date().toISOString(),
      upsertItem: (item, opts) => {
        // Work is use: a turn that runs for an hour keeps its own session, and
        // the idle clock starts from the last line the agent wrote.
        this.touch(threadId);
        const asked = item.kind === "approval" || item.kind === "question" ? this.withRoute(item) : null;
        this.upsertItem(asked?.item ?? item, opts);
        if (item.kind === "approval" || item.kind === "question") this.recountPending(threadId);
        if (asked?.sendTo) this.sendAsk(asked.item, asked.sendTo);
      },
      getItemByToolUse: (toolUseId) => this.itemByToolUse(threadId, toolUseId),
      onStatus: (status, error) => this.sessionStatus(threadId, status, error),
      onUnpromptedTurn: () => this.openUnpromptedTurn(threadId),
      onTurnComplete: (info) => this.turnCompleted(threadId, info),
      onSessionInit: (info) => this.sessionInit(threadId, info),
      onModelUsed: () => {},
      onCommands: (commands) => this.setThreadCommands(threadId, commands),
    };
  }

  private itemByToolUse(threadId: string, toolUseId: string): ToolCallItem | null {
    for (const [, s] of this.streamTimers) if (s.latest.kind === "tool" && s.latest.toolUseId === toolUseId) return s.latest as ToolCallItem;
    const r: any = this.db.sql.prepare(
      "SELECT json FROM items WHERE thread_id = ? AND json_extract(json,'$.toolUseId') = ? AND json_extract(json,'$.kind') = 'tool'",
    ).get(threadId, toolUseId);
    return r ? (JSON.parse(r.json) as ToolCallItem) : null;
  }

  /** A refusal on the plan's usage limit, from an agent covey can read one from. */
  private isLimitRefusal(threadId: string, text: string | undefined): boolean {
    return this.capsOf(threadId).usageLimit && isUsageLimit(text);
  }

  /** A failure on the credentials, from an agent whose credentials covey looks after. */
  private isAuthRefusal(threadId: string, text: string | undefined): boolean {
    return this.capsOf(threadId).credentials && isAuthFailure(text);
  }

  private sessionStatus(threadId: string, status: Parameters<SessionSink["onStatus"]>[0], error?: string) {
    const t = this.db.getThread(threadId);
    if (!t) return;
    t.status = status;
    t.lastError = error ?? null;
    const wasRunning = t.latestTurn?.state === "running";
    if (status === "error" && wasRunning) { t.latestTurn!.state = "error"; t.latestTurn!.completedAt = new Date().toISOString(); this.settleTitle(t, t.latestTurn!.turnId, !this.isLimitRefusal(threadId, error)); }
    // Before the emit: the record has to ride on the frame that carries
    // the failed turn, or the clients ring a bell for a thread covey is
    // already coming back to. `wasRunning`, because what covey holds is
    // the turn that was refused — a session that died with none would
    // leave the record naming whatever ran last and send that again.
    if (status === "error" && wasRunning && this.isLimitRefusal(threadId, error)) this.armUsageLimit(t, error!);
    this.putThreadAndEmit(t);
    if (status === "error" && wasRunning && t.latestTurn) void this.finishTurn(threadId, t.latestTurn.turnId);
    if (status === "error" && this.isAuthRefusal(threadId, error)) this.onAuthFailure(threadId, t.latestTurn?.turnId ?? null, error!);
  }

  private openUnpromptedTurn(threadId: string): string | null {
    const t = this.db.getThread(threadId);
    if (!t || t.movedTo) return null;
    const turnId = randomUUID();
    const now = new Date().toISOString();
    // An ordinary running turn with one mark on it: no message asked for
    // the work (#156). Everything downstream then treats it as a turn —
    // `sessionBusy` holds the session, the thread says running, and
    // `onTurnComplete` records the row and the tokens.
    //
    // It takes no checkpoint, so it reports no diff. A `before` tree
    // captured here would be a snapshot of a working tree the agent has
    // already changed, which reads as a diff and is not one, and
    // `turn.revert` refuses a turn with no checkpoint for the same reason.
    t.latestTurn = { turnId, state: "running", startedAt: now, completedAt: null, unprompted: true };
    t.status = "running";
    this.putThreadAndEmit(t);
    return turnId;
  }

  private turnCompleted(threadId: string, info: Parameters<SessionSink["onTurnComplete"]>[0]) {
    const t = this.db.getThread(threadId);
    if (!t) return;
    if (t.latestTurn && t.latestTurn.state === "running") {
      t.latestTurn.state = info.isError ? "error" : "completed";
      t.latestTurn.completedAt = new Date().toISOString();
      // The reply asks the reader something, so its end is news after all.
      if (t.latestTurn.by === "checkIn" && asksReader(info.result)) delete t.latestTurn.by;
    }
    this.settleTitle(t, t.latestTurn?.turnId, info.isError && !this.isLimitRefusal(threadId, info.result));
    if (t.latestTurn) {
      // These are this turn's own figures, not the session's running total.
      // An agent that reports no usage leaves the turn without figures, so a
      // client paints no count rather than a count of zero.
      if (this.capsOf(threadId).usage) {
        t.latestTurn.usage = info.usage;
        t.latestTurn.costUsd = info.usage.estimatedCostUsd;
        t.latestTurn.inputTokens = info.usage.inputTokens;
        t.latestTurn.outputTokens = info.usage.outputTokens;
      }
      this.recordTurn(t, info.usage);
    }
    t.status = "idle";
    t.lastMessageAt = new Date().toISOString();
    // Both of these come before the emit, and for one reason: a client
    // reads a turn going to `error` as the bell, so the record that says
    // covey is coming back must be on the same frame as the failure.
    if (info.isError && this.isLimitRefusal(threadId, info.result)) this.armUsageLimit(t, info.result);
    // A turn that answered is a limit that has passed, whatever covey was
    // waiting for, so the chain of waits starts again from one.
    else if (!info.isError) t.usageLimit = null;
    // A turn that answered has read the list of stopped processes.
    if (!info.isError) t.stoppedProcesses = null;
    if (!info.isError && t.continuedFrom?.preface) t.continuedFrom = { ...t.continuedFrom, preface: null };
    this.putThreadAndEmit(t);
    // The one sentence a cover screen shows instead of the reply (#172).
    // Beside the turn, as a title and a chain's sentence are: until it
    // lands a small screen paints the reply's own first sentence.
    if (t.latestTurn) void this.nameReply(threadId, t.latestTurn.turnId);
    if (t.latestTurn) {
      if (info.userMessageUuid) { const cp = this.db.getCheckpoint(threadId, t.latestTurn.turnId); if (cp) this.db.putCheckpoint({ ...cp, threadId, userMessageUuid: info.userMessageUuid }); }
      void this.finishTurn(threadId, t.latestTurn.turnId);
    }
    // A turn that answered is a session that authenticated, so the one
    // restart this thread is allowed comes back for the next rotation.
    if (info.isError && this.isAuthRefusal(threadId, info.result)) this.onAuthFailure(threadId, t.latestTurn?.turnId ?? null, info.result);
    else if (!info.isError) this.forgetAuthFailure(threadId);
  }

  private sessionInit(threadId: string, info: Parameters<SessionSink["onSessionInit"]>[0]) {
    // The user updated Claude Code under a running daemon, so the model
    // list this machine reported is a version old. A session says which
    // version it is, which is the one signal that costs nothing — the
    // alternative is a daemon that offers last week's models until it
    // restarts.
    if (!this.capsOf(threadId).models) return;
    if (info.version && info.version !== this.machine.claudeCodeVersion) {
      this.noteClaudeVersion(info.version);
      if (this.opts.readModels) void this.refreshModels();
      else this.emitShell({ kind: "machine.updated", machine: this.machine });
    }
  }

  /**
   * Replace the thread's `/` menu and tell the clients watching it. An
   * unchanged list is dropped here, because the SDK re-sends the whole list
   * on every session start and a thread event costs a seq.
   *
   * The list is stored, so a thread that has run before still has a menu after
   * the daemon restarts. A thread that has never run shows a list lent from a
   * sibling (`commandsFor`) until a session answers for it. The first report
   * is always stored, so the thread stops borrowing; it is sent only when it
   * differs from the lent list the clients already hold.
   */
  setThreadCommands(threadId: string, commands: SlashCommandInfo[]) {
    const own = this.db.threadCommands(threadId);
    if (own && sameCommands(own, commands)) return;
    const thread = this.db.getThread(threadId);
    const shown = own ?? (thread ? this.db.lentCommands(thread.projectId) : null);
    this.db.putThreadCommands(threadId, commands);
    if (shown && sameCommands(shown, commands)) return;
    this.emitThread(threadId, { kind: "commands.updated", commands });
  }

  private recountPending(threadId: string) {
    const count = (routed: boolean): number => Number((this.db.sql.prepare(
      `SELECT COUNT(*) AS n FROM items WHERE thread_id = ? AND json_extract(json,'$.status') = 'pending' AND json_extract(json,'$.kind') IN ('approval','question') AND (COALESCE(json_extract(json,'$.route.state'),'') = 'supervisor') = ?`,
    ).get(threadId, routed ? 1 : 0) as { n: number }).n);
    const t = this.db.getThread(threadId);
    // A request that waits on the supervisor is not the reader's yet (#54).
    const reader = count(false);
    const routed = count(true);
    if (t && (t.pendingApprovals !== reader || (t.routedAsks ?? 0) !== routed)) {
      t.pendingApprovals = reader;
      if (routed > 0) t.routedAsks = routed; else delete t.routedAsks;
      this.putThreadAndEmit(t);
    }
  }

  // ---- questions of a spawned thread (#54) ----------------------------------

  /**
   * The item as it will be stored. A new request of a thread with a live
   * supervisor gets a route; a later version of the same request keeps the
   * route the stored one has, because the session builds it from the first.
   * `sendTo` is set once, for the first version only.
   */
  private withRoute(item: AskItem): { item: AskItem; sendTo: string | null } {
    if (item.route) return { item, sendTo: null };
    const stored = this.db.getItem(item.id) as AskItem | null;
    if (stored) return { item: stored.route ? { ...item, route: stored.route } : item, sendTo: null };
    if (item.status !== "pending") return { item, sendTo: null };
    const member = this.db.getThread(item.threadId);
    const sup = supervisorOf(member, (id) => this.db.getThread(id), (id) => this.peerName(id));
    const at = new Date().toISOString();
    if ("none" in sup) {
      // Only a thread that has a supervisor can be escalated from one.
      const to = member?.origin?.parentThreadId ?? member?.origin?.remoteParent?.threadId;
      return { item: to && !member!.reviewOf ? { ...item, route: { to, state: "escalated", at, reason: sup.none } } : item, sendTo: null };
    }
    const remote = sup.machineId ? { machineId: sup.machineId, machineName: sup.machineName } : {};
    return { item: { ...item, route: { to: sup.to, state: "supervisor", at, ...remote } }, sendTo: sup.to };
  }

  /** The name of a peer, or null when this daemon no longer knows it (#306). */
  private peerName(machineId: string): string | null {
    const p = peerFor(this.peers(), machineId);
    return p ? p.name : null;
  }

  /**
   * The pending request an answer is for. A thread that speaks for itself
   * answers only what it supervises (#54), on this machine or from another
   * machine of the fleet (#306); a client that names no thread is the reader,
   * and may answer all.
   */
  private pendingFor(s: AgentSession, threadId: string, requestId: string, caller: string): () => void {
    if (!s.pendingItem(requestId)) throw new EngineError("not_found", "request no longer pending");
    if (!caller) return () => {};
    const member = this.db.getThread(threadId);
    const parent = member?.origin?.parentThreadId ?? member?.origin?.remoteParent?.threadId;
    if (!member || member.reviewOf || parent !== caller) {
      throw new EngineError("forbidden", "only the thread that spawned this one may answer its request");
    }
    // The reader holds an escalated request, so a late supervisor must not race them.
    if ((this.db.getItem(`req:${requestId}`) as AskItem | null)?.route?.state === "escalated") {
      throw new EngineError("forbidden", "this request now waits on the reader, not on the thread that spawned this one");
    }
    return () => this.note(threadId, "info", "The thread that spawned this one answered the request.");
  }

  /**
   * Send the request to the supervisor as a turn. A failure escalates it.
   *
   * The item comes raw from the session, so it is redacted here with the
   * member's own secrets before it goes anywhere. The supervisor's redactor
   * does not know them, and on another machine (#306) nothing does.
   */
  private sendAsk(raw: AskItem, to: string) {
    const item = this.redact(raw.threadId, raw);
    if (item.route?.machineId) { this.relayOut(item, "ask"); return; }
    const member = this.db.getThread(item.threadId);
    if (!member) return;
    void this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: to, turnId: randomUUID(), text: askTurnText(member, item), system: true })
      .catch((e) => this.escalateAsk(item.threadId, item.id, `the request could not be sent to its supervisor: ${e?.message ?? e}`));
  }

  /** Move a request from the supervisor to the reader, and say so in both threads. */
  private escalateAsk(threadId: string, itemId: string, reason: string, tellSupervisor = true) {
    const item = this.db.getItem(itemId) as AskItem | null;
    if (!item || item.status !== "pending" || item.route?.state !== "supervisor") return;
    const to = item.route.to;
    const { away: _away, ...route } = item.route;
    const escalated = { ...item, route: { ...route, state: "escalated", reason }, updatedAt: new Date().toISOString() } as AskItem;
    this.upsertItem(escalated);
    this.recountPending(threadId);
    this.note(threadId, "warning", escalatedNote(reason));
    const member = this.db.getThread(threadId);
    if (!tellSupervisor || !member) return;
    // A remote supervisor is told only when it took the request: one that
    // never read it has nothing to stop answering.
    if (route.machineId) { if (route.deliveredAt) this.relayOut(escalated, "escalated", reason); return; }
    const sup = this.db.getThread(to);
    if (sup && !sup.archivedAt && !sup.movedTo) {
      void this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: to, turnId: randomUUID(), text: escalatedTurnText(member, item, reason), system: true }).catch(() => {});
    }
  }

  /**
   * Send the supervisor its one reminder, and write down that covey sent it,
   * before the turn goes: a tick that comes while the turn starts must not
   * send a second one. A turn that cannot be sent escalates, as in `sendAsk`.
   */
  private remindSupervisor(item: AskItem) {
    const member = this.db.getThread(item.threadId);
    if (!member || !item.route) return;
    this.upsertItem({ ...item, route: { ...item.route, remindedAt: new Date(this.now()).toISOString() }, updatedAt: new Date().toISOString() } as AskItem);
    this.opts.log?.(`ask reminded thread=${item.route.to.slice(0, 8)} member=${item.threadId.slice(0, 8)}`);
    void this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: item.route.to, turnId: randomUUID(), text: reminderTurnText(member, item), system: true })
      .catch((e) => this.escalateAsk(item.threadId, item.id, `the reminder could not be sent to its supervisor: ${e?.message ?? e}`));
  }

  /**
   * On the watch tick: escalate each request whose supervisor is gone, and
   * remind a supervisor that is silent (#310). A silence never escalates: the
   * reader does not use the member thread, so a question box there would come
   * out of the blue. The supervisor asks the reader in its own words instead.
   */
  fireRoutes(): string[] {
    const rows = this.db.sql.prepare(
      "SELECT json FROM items WHERE json_extract(json,'$.status') = 'pending' AND json_extract(json,'$.route.state') = 'supervisor'",
    ).all() as { json: string }[];
    const fired: string[] = [];
    for (const r of rows) {
      const item = JSON.parse(r.json) as AskItem;
      // A request that no live session holds can never be answered: the
      // daemon restarted under it. It expires and says nothing, because an
      // escalation would give the reader a request that refuses every answer.
      if (!this.sessions.get(item.threadId)?.pendingItem(item.requestId)) {
        this.upsertItem({ ...item, status: "expired", updatedAt: new Date().toISOString() } as AskItem);
        this.recountPending(item.threadId);
        continue;
      }
      if (item.route!.machineId) { if (this.fireRemoteRoute(item)) fired.push(item.id); continue; }
      const sup = this.db.getThread(item.route!.to);
      const gone = !sup || sup.archivedAt || sup.movedTo;
      if (gone) this.escalateAsk(item.threadId, item.id, "its supervisor is gone");
      // The reminder waits for an idle supervisor, as a timer does: one that
      // works may be asking the reader right now, and the turn would land
      // behind the words the reader is reading.
      else if (routeNeedsReminder(item.route, this.now()) && !threadIsBusy(sup)) this.remindSupervisor(item);
      else continue;
      fired.push(item.id);
    }
    return fired;
  }

  // ---- the same, with the supervisor on another machine (#306) -------------

  /** The requests whose relay is in flight, so a tick does not send a second one. */
  private relaying = new Set<string>();

  /**
   * One tick for a request whose supervisor is on another machine. True when
   * covey acted. A machine that left the peer list escalates; a request not
   * yet delivered is sent again; a delivered one gets its one reminder. A
   * machine that is away is never a reason to move the request to the reader.
   */
  private fireRemoteRoute(item: AskItem): boolean {
    const route = item.route!;
    if (!this.peerName(route.machineId!)) {
      this.escalateAsk(item.threadId, item.id, "its supervisor's machine is no longer in this machine's list of the fleet", false);
      return true;
    }
    if (!route.deliveredAt) { this.relayOut(item, "ask"); return true; }
    if (routeNeedsReminder(route, this.now())) { this.relayOut(item, "remind"); return true; }
    return false;
  }

  /**
   * Send one relay to the supervisor's machine and write down what came back.
   * The record goes on the item only after the far side took it, so a machine
   * that is away is tried again on the next tick and the reminder is never
   * lost. `away` is written only when it changes, so a laptop asleep for a
   * night does not repaint the row every fifteen seconds.
   */
  private relayOut(item: AskItem, kind: AskRelay["kind"], reason?: string) {
    const route = item.route;
    const member = this.db.getThread(item.threadId);
    if (!route?.machineId || !member || this.relaying.has(`${item.id}:${kind}`)) return;
    const key = `${item.id}:${kind}`;
    this.relaying.add(key);
    const params: AskRelay = {
      // Redacted again here: every caller hands a stored copy or a redacted
      // one, and a value of the member's secrets must never leave this machine.
      kind, to: route.to, item: this.redact(item.threadId, { ...item, route: undefined } as AskItem),
      from: { machineId: this.machine.machineId, machineName: this.machine.name, threadId: member.id, title: member.title },
      ...(reason ? { reason } : {}),
    };
    const send = this.opts.relay ?? ((id: string, p: AskRelay) => relayAsk({ machineId: this.machine.machineId, fleet: this.machine.settings.fleet, everyFleet: member.origin?.remoteParent?.everyFleet === true }, this.peers(), id, p));
    void send(route.machineId, params).then((answer) => {
      if (kind === "escalated") return;
      if ("gone" in answer) { this.escalateAsk(item.threadId, item.id, answer.gone, false); return; }
      if ("busy" in answer) return;
      const now = this.db.getItem(item.id) as AskItem | null;
      if (!now?.route || now.status !== "pending" || now.route.state !== "supervisor") return;
      const { away: _away, ...rest } = now.route;
      const at = new Date(this.now()).toISOString();
      this.upsertItem({ ...now, route: { ...rest, ...(kind === "ask" ? { deliveredAt: at } : { remindedAt: at }) }, updatedAt: new Date().toISOString() } as AskItem);
      this.opts.log?.(`ask ${kind === "ask" ? "relayed" : "reminded"} to=${route.machineName ?? route.machineId} thread=${route.to.slice(0, 8)} member=${item.threadId.slice(0, 8)}`);
    }, (e) => {
      if (kind === "escalated") return;
      const why = e instanceof Error ? e.message : String(e);
      const now = this.db.getItem(item.id) as AskItem | null;
      if (!now?.route || now.status !== "pending" || now.route.state !== "supervisor" || now.route.away === why) return;
      this.upsertItem({ ...now, route: { ...now.route, away: why }, updatedAt: new Date().toISOString() } as AskItem);
    }).finally(() => this.relaying.delete(key));
  }

  /** What the supervisor's daemon has delivered, by request and kind, so a relay sent twice makes one turn. */
  private relayed = new Set<string>();

  /**
   * `ask.relay`: a daemon of the fleet puts a spawned thread's request in its
   * supervisor's thread here (#306). The turn text is made here from the
   * fields, never taken from the sender. A supervisor that is gone says so,
   * and the sender moves the request to the reader.
   */
  async relayIn(p: AskRelay): Promise<AskRelayAnswer> {
    const kinds = ["ask", "remind", "escalated"];
    if (!p || !kinds.includes(p.kind) || typeof p.to !== "string" || !p.from || typeof p.from.machineId !== "string" || typeof p.from.threadId !== "string" || typeof p.from.machineName !== "string"
      || !p.item || (p.item.kind !== "question" && p.item.kind !== "approval") || typeof p.item.requestId !== "string") {
      throw new EngineError("bad_body", "ask.relay needs a kind, a supervisor thread, the thread that asked and its request");
    }
    const sup = this.db.getThread(p.to);
    if (!sup) return { gone: "its supervisor was deleted" };
    const gone = goneReason(sup);
    if (gone) return { gone: gone.none };
    const key = `${p.from.machineId}:${p.item.requestId}:${p.kind}`;
    if (this.relayed.has(key)) return { delivered: true };
    // The reminder waits for an idle supervisor, as on one machine.
    if (p.kind === "remind" && threadIsBusy(sup)) return { busy: true };
    const asker = { id: p.from.threadId, title: String(p.from.title ?? ""), machine: p.from.machineName };
    const item = p.item as AskItem;
    const text = p.kind === "ask" ? askTurnText(asker, item)
      : p.kind === "remind" ? reminderTurnText(asker, item)
      : escalatedTurnText(asker, item, String(p.reason ?? "the reader holds it now"));
    // Kept before the turn goes, so a second relay that arrives meanwhile (a
    // sender whose try ran out of time) makes no second turn. Taken back when
    // the turn fails, and the failure goes back to the sender, which keeps the
    // request and tries again on its next tick. The oldest keys go first past
    // `RELAYED_MAX`.
    this.relayed.add(key);
    if (this.relayed.size > RELAYED_MAX) this.relayed.delete(this.relayed.values().next().value!);
    try {
      await this.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: sup.id, turnId: randomUUID(), text, system: true });
    } catch (e) {
      this.relayed.delete(key);
      this.opts.log?.(`ask.relay turn failed thread=${sup.id.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}`);
      throw new EngineError("relay", `the supervisor's turn could not start: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { delivered: true };
  }

  // ---- the check-ins of spawned threads -------------------------------------

  private makeCheckIns(): CheckIns {
    return new CheckIns({
      now: () => this.now(),
      threads: () => this.db.listThreads(),
      thread: (id) => this.db.getThread(id),
      items: (id, limit) => this.db.listItems(id, limit).items,
      supervisor: (t) => {
        const sup = supervisorOf(t, (id) => this.db.getThread(id), (id) => this.peerName(id));
        return "none" in sup ? null : sup;
      },
      held: (id) => this.holds.has(id),
      isChat: (t) => isChatProject(this.db.getProject(t.projectId)),
      redact: (id, r) => this.redact(id, r),
      save: (t) => { this.putThreadAndEmit(t); },
      relay: (member, machineId, p) => {
        const params: CheckInRelay = { ...p, from: { machineId: this.machine.machineId, machineName: this.machine.name } };
        const here = { machineId: this.machine.machineId, fleet: this.machine.settings.fleet, everyFleet: member.origin?.remoteParent?.everyFleet === true };
        return this.opts.relayCheckIn ? this.opts.relayCheckIn(machineId, params) : relayCheckIn(here, this.peers(), machineId, params);
      },
      send: async (to, text, data) => {
        const by = data.news ? {} : { by: "checkIn" as const };
        const shared: Shared = { turn: () => ({ thread: to, text, ...by, onError: (m) => `Covey could not deliver a check-in of the threads this one spawned: ${m}.` }) };
        await this.events.emit([draft("members.checkIn", to, data)], { shared });
      },
      log: (m) => this.opts.log?.(m),
    });
  }

  /** On the watch tick: tell each supervisor what its members did. A test calls it by hand. */
  fireCheckIns(): Promise<string[]> {
    return this.checkIns.fire();
  }

  /** `checkIn.relay`: a daemon of the fleet reports the members it holds to their supervisor here. */
  checkInRelay(p: CheckInRelay): AskRelayAnswer {
    const answer = this.checkIns.relayIn(p, goneReason);
    if (!answer) throw new EngineError("bad_body", "checkIn.relay needs a supervisor thread, the machine that sends it and one report or more");
    return answer;
  }

  // ---- copies of the fleet's conversations ----------------------------------

  /** `sync.changes`: what moved here since a revision, for a machine that keeps a copy. */
  syncChanges(since: number, store?: string): SyncChanges {
    return syncChanges(this.db.sql, this.machine.settings.fleet ?? null, since, store);
  }

  /** `sync.items` and `sync.transcript`: one part of a conversation. */
  async syncPart(part: "items" | "transcript", q: { threadId: string; epoch?: string; cursor: number }): Promise<SyncPart> {
    const p = await syncPart(this.db.sql, part, q);
    if (!p) throw new EngineError("not_found", "thread not found");
    return p;
  }

  copyStatus(): { enabled: boolean; sources: CopySource[] } {
    return { enabled: !!this.copies && this.machine.settings.keepCopies !== false, sources: this.copies?.sources() ?? [] };
  }

  private copySource(machineId: string): { copies: Copies; source: CopySource } {
    const source = this.copies?.sources().find((s) => s.machineId === machineId);
    if (!this.copies || !source) throw new EngineError("no_copy", `${this.machine.name} holds no copy of that machine`);
    return { copies: this.copies, source };
  }

  copyShell(machineId: string): CopyShell {
    const { copies, source } = this.copySource(machineId);
    return copyShell(copies, source, this.threadsOfAll(copies));
  }

  /** The threads here, then those of each machine this one holds a copy of. */
  private threadsOfAll(copies: Copies): ThreadsOf[] {
    return [
      { machineId: this.machine.machineId, name: this.machine.name, threads: this.db.listThreads() },
      ...copies.sources().map((s) => ({ machineId: s.machineId, name: s.name, threads: copies.threads(s.machineId) })),
    ];
  }

  /** The machines that must still hear that a conversation of theirs went on here. */
  private owedMachines(): Set<string> {
    return new Set([...this.unsettled].flatMap((id) => this.db.getThread(id)?.continuedFrom?.machineId ?? []));
  }

  copyThread(machineId: string, threadId: string, limit = 200, beforeSeq?: number): ThreadSnapshot {
    const { copies, source } = this.copySource(machineId);
    const held = copies.thread(machineId, threadId);
    if (!held?.read) throw new EngineError("not_copied", `${this.machine.name} has not copied this conversation from ${source.name} yet`);
    return { seq: 0, thread: atRest(held.thread), ...copies.items(machineId, threadId, limit, beforeSeq), commands: null };
  }

  copyForget(machineId: string): void {
    this.copies?.forget(machineId);
  }

  /** Go on here with a conversation of a machine that is away. */
  continueCopy(machineId: string, threadId: string): Promise<{ threadId: string; projectId: string }> {
    const key = `${machineId}/${threadId}`;
    const held = this.continuing.get(key);
    if (held) return held;
    const run = this.continueCopyNow(machineId, threadId).finally(() => this.continuing.delete(key));
    this.continuing.set(key, run);
    return run;
  }

  private async continueCopyNow(machineId: string, threadId: string): Promise<{ threadId: string; projectId: string }> {
    const { copies, source } = this.copySource(machineId);
    // A thread that was put away does not hold the conversation: the reader asks for it again.
    const live = this.threadsOfAll(copies).map((m) => ({ ...m, threads: m.threads.filter((t) => !t.movedTo && !t.archivedAt) }));
    const at = wentOn(machineId, live).get(threadId);
    if (at?.machineId === this.machine.machineId) return { threadId: at.thread.id, projectId: at.thread.projectId };
    if (at) throw new EngineError("continued", `this conversation of ${source.name} already went on on ${at.name}, as "${at.thread.title}" (${at.thread.id.slice(0, 8)}). Go on with it there`);
    const held = copies.thread(machineId, threadId);
    if (!held?.read) throw new EngineError("not_copied", `${this.machine.name} has not copied this conversation from ${source.name} yet, so it cannot go on here`);
    const exp = copyExport(copies, source, held);
    const level = chatLevel(held.project);
    const landed = level ? await this.importChat(exp, level === "project" ? await this.projectOfCopiedChat(copies, machineId, held.project) : undefined) : await this.importThread(exp, {});
    const t = this.db.getThread(landed.threadId)!;
    // The other machine may still be at work: only the network between the two
    // is known to be down. So what covey does by itself for this thread stays
    // there, or two machines would merge one pull request.
    delete t.timer; delete t.usageLimit; delete t.stoppedProcesses;
    if (t.watch?.state === "watching") this.endWatch(t, "dropped", `${source.name} may still watch it. When ${source.name} answers again, this machine takes the watch over. To watch it from here now, run \`covey pr watch ${t.watch.number}\`.`);
    t.archivedAt = null;
    t.continuedFrom = continuedFrom(exp, held.thread, t, exp.transcripts.length ? null : this.writeConversation(t, exp));
    this.unsettled.add(t.id);
    this.putThreadAndEmit(t);
    this.opts.log?.(`continued thread=${t.id.slice(0, 8)} from the copy of ${source.name} thread=${threadId.slice(0, 8)}`);
    return landed;
  }

  /** The project here that a copied project chat is about, cloned when this machine does not hold it. */
  private async projectOfCopiedChat(copies: Copies, machineId: string, chat: Project): Promise<string> {
    const about = copies.projects(machineId).find((p) => p.id === chat.chatOf);
    if (!about) throw new EngineError("no_project", "the copy does not hold the project of this chat");
    const project = { ...about, remoteUrl: cleanRemote({ remoteUrl: about.remoteUrl ?? null, repositoryIdentity: about.repositoryIdentity }) };
    return (await this.projectForImport({ project }, {})).id;
  }

  /** The words of a conversation whose transcript was not copied, as a file the agent can read. */
  private writeConversation(t: Thread, exp: ThreadExport): string {
    const dir = threadFilesDir(this.threadCwd(t), t.id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "conversation.md");
    writeFileSync(file, conversationText(t.title, exp.items));
    return file;
  }

  /** A machine that was away answers: tell it about each conversation of its own that went on here. */
  private async settleContinued(machineId: string, call: RelayRpc["call"]): Promise<void> {
    for (const id of [...this.unsettled]) {
      const from = this.db.getThread(id)?.continuedFrom;
      if (!from || from.settled) { this.unsettled.delete(id); continue; }
      if (from.machineId !== machineId) continue;
      const answer = (await call("copy.settle", { threadId: from.threadId, machineId: this.machine.machineId, newThreadId: id, seq: from.seq, running: from.running === true })) as CopySettleAnswer;
      // The row is read again: a turn may have written it during the call.
      const t = this.db.getThread(id);
      if (!t?.continuedFrom || answer.state === "busy") continue;
      const settled = answer.state;
      const project = this.db.getProject(t.projectId);
      const isChat = isChatProject(project ?? undefined);
      // A chat has one holder, and the first machine to settle is it.
      const yields = settled === "gone" && isChat && !!answer.movedTo && !t.movedTo;
      if (yields && (this.heldOrRunning(t) || this.sessions.get(id)?.busy)) continue;
      if (settled === "moved" && !t.movedTo && from.resumeWatch && t.watch && t.watch.state === "dropped" && !t.archivedAt) t.watch = { ...t.watch, state: "watching", reason: null, endedAt: null };
      t.continuedFrom = { ...t.continuedFrom, settled };
      this.unsettled.delete(id);
      this.putThreadAndEmit(t);
      this.note(id, settled === "moved" ? "info" : "warning", settledNote(answer, from.machineName, from.threadId, t, isChat));
      if (yields && project) {
        this.markMoved(id, answer.movedTo!.machineId, answer.movedTo!.threadId);
        this.putChatHolder(project, { machineId: answer.movedTo!.machineId });
      }
    }
  }

  /** `copy.settle`: another machine went on with this conversation while this one was away. */
  copySettle(p: { threadId: string; machineId: string; newThreadId: string; seq: number; running: boolean }): CopySettleAnswer {
    const t = this.db.getThread(p.threadId);
    // The first answer was lost on the way, so the machine that has the conversation asks again.
    if (t?.movedTo?.machineId === p.machineId && t.movedTo.threadId === p.newThreadId) return { state: "moved" };
    const project = t && this.db.getProject(t.projectId);
    const isChat = isChatProject(project ?? undefined);
    const busy = !!t && (this.heldOrRunning(t) || this.sessions.get(t.id)?.busy === true);
    const state = settleState(t, busy, p, t && !busy ? this.db.listItems(t.id, 200).items : [], isChat);
    const nameOf = (id: string) => (id === this.machine.machineId ? this.machine.name : peerFor(this.peers(), id)?.name ?? "another machine");
    const who = nameOf(p.machineId);
    if (state === "gone") return { state, ...(t?.movedTo ? { movedTo: { ...t.movedTo, machineName: nameOf(t.movedTo.machineId) } } : {}) };
    if (state === "moved") {
      this.note(p.threadId, "info", `This conversation went on on ${who} while this machine could not be reached, and it lives there now.`);
      this.markMoved(p.threadId, p.machineId, p.newThreadId);
      if (isChat && project) this.putChatHolder(project, { machineId: p.machineId });
    } else if (state === "diverged") {
      this.note(p.threadId, "warning", `This conversation went on on ${who} too, while this machine could not be reached. Both copies stay. Read the other one with \`covey threads read ${p.newThreadId.slice(0, 8)}\`.`);
    }
    return { state };
  }

  /** Write down which machine holds the chat of a hidden project: this one (`null`), or another. */
  private putChatHolder(p: Project, movedTo: Project["movedTo"]): Project {
    const next: Project = { ...p, movedTo, updatedAt: new Date().toISOString() };
    if (!movedTo) delete next.movedTo;
    this.db.putProject(next);
    this.emitShell({ kind: "project.upserted", project: next });
    return next;
  }

  // ---- move between machines ----------------------------------------------

  async exportThread(threadId: string): Promise<ThreadExport> {
    const thread = this.db.getThread(threadId);
    if (!thread) throw new EngineError("not_found", "thread not found");
    if (this.heldOrRunning(thread)) throw new EngineError("busy", this.holds.has(thread.id) ? HELD_REFUSAL : "interrupt the running turn before moving");
    const project = this.db.getProject(thread.projectId)!;
    // flush any throttled streaming items first
    for (const [k, s] of this.streamTimers) if (s.latest.threadId === threadId) { clearTimeout(s.timer); this.streamTimers.delete(k); this.persistItem(s.latest); }
    const transcripts = this.db.transcriptSubpaths(thread.id, thread.sessionId)
      .map((subpath) => ({ subpath, entries: this.db.loadTranscript(thread.id, thread.sessionId, subpath) ?? [] }));
    return {
      version: 1, exportedAt: new Date().toISOString(),
      sourceMachineId: this.machine.machineId, sourceMachineName: this.machine.name,
      project: {
        title: project.title, workspaceRoot: project.workspaceRoot, repositoryIdentity: project.repositoryIdentity,
        ...(project.kind ? { kind: project.kind } : {}),
        ...(project.localId ? { localId: project.localId } : {}),
        ...(project.chatOf ? { chatOf: project.chatOf } : {}),
        ...(project.baseBranch ? { baseBranch: project.baseBranch } : {}),
        // The export goes to another machine, and a credential in the URL never does (#258).
        remoteUrl: cleanRemote({ remoteUrl: project.remoteUrl ?? (isGitRepo(project.workspaceRoot) ? await remoteUrl(project.workspaceRoot) : null), repositoryIdentity: project.repositoryIdentity }),
      },
      thread, items: this.db.allItems(threadId), transcripts,
    };
  }

  /** The project an export lands in: the one named, else this machine's own of the same pool, else a new one. */
  private async projectForImport(exp: Pick<ThreadExport, "project">, opts: { projectId?: string; url?: string }): Promise<Project> {
    let project = opts.projectId ? this.db.getProject(opts.projectId) : null;
    if (!project && exp.project.repositoryIdentity) {
      // The same base branch first, because the same repository on another base is another project.
      const pool = projectPool(exp.project);
      project = this.db.listProjects().find((p) => pool !== null && projectPool(p) === pool) ?? this.db.listProjects().find((p) => p.repositoryIdentity === exp.project.repositoryIdentity) ?? null;
    }
    // A local thread moves to the machine's own copy of that local project,
    // and covey makes the directory when there is none — the same step a
    // repository gets, which is a clone.
    if (!project && exp.project.kind === "local" && exp.project.localId) {
      const localId = exp.project.localId;
      project = this.db.listProjects().find((p) => p.kind === "local" && p.localId === localId) ?? null;
      if (!project) {
        await this.apply({ type: "project.create", local: localId, title: exp.project.title });
        project = this.db.listProjects().find((p) => p.kind === "local" && p.localId === localId) ?? null;
      }
    }
    if (!project) {
      const url = opts.url ?? exp.project.remoteUrl;
      if (!url) throw new EngineError("no_project", "no project here for this repository, and no URL to clone it from");
      await this.apply({ type: "project.create", url, title: exp.project.title, ...(exp.project.baseBranch ? { baseBranch: exp.project.baseBranch } : {}) });
      project = this.db.listProjects().find((p) => p.repositoryIdentity === normaliseRemote(url)) ?? null;
    }
    if (!project) throw new EngineError("no_project", "no destination project; pass projectId or url");
    return project;
  }

  /** Write an imported thread down with its items. */
  private putImported(t: Thread, items: TimelineItem[]): void {
    const free = withFreeIds(items, (id) => this.db.hasItem(id), t.id);
    this.db.transaction(() => {
      this.db.putThread(t);
      for (const item of free) {
        const moved = { ...item, threadId: t.id, seq: this.db.nextThreadSeq(t.id) };
        this.db.putItem((moved.kind === "approval" || moved.kind === "question") && moved.status === "pending" ? { ...moved, status: "expired" as const } : moved);
      }
    });
    // A thread that was moved here by hand takes the settling along.
    if (t.continuedFrom && !t.continuedFrom.settled) this.unsettled.add(t.id);
  }

  async importThread(exp: ThreadExport, opts: { projectId?: string; url?: string }): Promise<{ threadId: string; projectId: string }> {
    const project = await this.projectForImport(exp, opts);
    const threadId = randomUUID();
    const now = new Date().toISOString();
    // The thread's own worktree, here. Its branch comes along when the source
    // pushed it; otherwise the thread starts from the default branch and is
    // told so, because the work on that branch is still on the other machine.
    const tree = await this.newWorktree(project, threadId.slice(0, 8), exp.thread.branch);
    const t: Thread = {
      ...exp.thread, id: threadId, projectId: project.id, status: "idle", lastError: null,
      worktreePath: tree.worktreePath, branch: tree.branch, movedTo: null, pendingApprovals: 0, queuedTurns: 0, updatedAt: now,
      latestTurn: exp.thread.latestTurn && exp.thread.latestTurn.state === "running" ? { ...exp.thread.latestTurn, state: "interrupted" } : exp.thread.latestTurn,
    };
    // An export carries names, never values (#126), so the thread arrives with
    // nothing behind them. Drop the names rather than keep a list that lies,
    // and say which ones went — the reader sets them again here.
    const lostSecrets = exp.thread.secretKeys ?? [];
    delete t.secretKeys;
    // What a supervisor heard over there says nothing about the thread here.
    delete t.checkIn;
    this.putImported(t, exp.items);
    // The transcript names the directory the session ran in: the thread's old
    // worktree, or the project directory for a thread from before worktrees.
    const from = exp.thread.worktreePath ?? exp.project.workspaceRoot;
    const to = t.worktreePath ?? project.workspaceRoot;
    for (const tr of exp.transcripts) {
      this.db.appendTranscript(threadId, t.sessionId, tr.subpath, tr.entries.map((e) => rewriteCwd(e, from, to)));
    }
    const noteNow = new Date().toISOString();
    let where = "";
    if (t.worktreePath && tree.carried) where = ` The thread works in a worktree on ${t.branch}, fetched from origin.`;
    else if (t.worktreePath) {
      where = ` The thread works in a new worktree on ${t.branch}.`;
      if (exp.thread.branch) where += ` The branch ${exp.thread.branch} is not on origin, so its commits are still on ${exp.sourceMachineName}.`;
    }
    this.persistItem({ id: `note:${randomUUID()}`, threadId, turnId: null, seq: 0, createdAt: noteNow, updatedAt: noteNow, kind: "note", tone: "info", text: `${exp.fromCopy ? `Continued here from this machine's copy, because ${exp.sourceMachineName} cannot be reached.` : `Moved here from ${exp.sourceMachineName} (${from}).`}${where}` });
    if (tree.cleanStart) this.note(threadId, ...cleanStartNote(tree.cleanStart));
    if (lostSecrets.length) {
      this.note(threadId, "warning", `This thread set ${lostSecrets.join(", ")} on ${exp.sourceMachineName}. A value never leaves the machine that holds it, so press e on this thread here to set them again.`);
    }
    this.emitUpserted(this.db.getThread(threadId)!);
    return { threadId, projectId: project.id };
  }

  /**
   * The covey chat arrives from another machine of its fleet (#270).
   *
   * It lands in this machine's own chat project, which this call makes, and
   * never in a project the export names: the chat's identity is a local id no
   * reader can type, so the ordinary import would make a project called
   * `covey` that no client reads as the chat. A machine that already holds a
   * chat project refuses by name, an archived one included, because two
   * chats is what `chatTarget` exists to prevent. The session that runs here
   * is a new one, so it gets *this* daemon's admin key.
   *
   * The paths of the chat's dropped files name the old machine's directory and
   * the old thread, so they are rewritten to the new ones; the files
   * themselves arrive one at a time through `chat.putFile`.
   */
  async importChat(exp: ThreadExport, projectId?: string): Promise<{ threadId: string; projectId: string }> {
    const level = chatLevel(exp.project);
    if (!level) throw new EngineError("bad_request", "this export is not a covey chat");
    if (level === "project" && !projectId) throw new EngineError("bad_request", "a project chat lands beside its project, and none was named");
    const localId = level === "covey" ? COVEY_CHAT_LOCAL_ID : level === "fleet" ? FLEET_CHAT_LOCAL_ID : projectChatLocalId(projectId!);
    if (this.db.listProjects().some((p) => p.kind === "local" && p.localId === localId && !p.movedTo)) {
      throw new EngineError("has_chat", `${this.machine.name} already holds a ${level} chat${level === "project" ? " for this project" : ""}, so moving one here would make two. Nothing was changed`);
    }
    const project = level === "covey" ? this.ensureChatProject() : this.ensureScopedChat(level === "project" ? projectId : undefined);
    const threadId = randomUUID();
    const now = new Date().toISOString();
    const oldStore = join(exp.project.workspaceRoot, ".covey", "threads", exp.thread.id);
    const newStore = join(project.workspaceRoot, ".covey", "threads", threadId);
    const t: Thread = {
      ...exp.thread, id: threadId, projectId: project.id, status: "idle", lastError: null, worktreePath: null, branch: null,
      movedTo: null, pendingApprovals: 0, queuedTurns: 0, updatedAt: now, archivedAt: null,
      latestTurn: exp.thread.latestTurn?.state === "running" ? { ...exp.thread.latestTurn, state: "interrupted" } : exp.thread.latestTurn,
    };
    // Names, never values (#126): a chat's secrets stay on the machine that holds them.
    const lostSecrets = exp.thread.secretKeys ?? [];
    delete t.secretKeys;
    const items = JSON.parse(JSON.stringify(exp.items).split(JSON.stringify(oldStore).slice(1, -1)).join(JSON.stringify(newStore).slice(1, -1))) as TimelineItem[];
    this.putImported(t, items);
    for (const tr of exp.transcripts) {
      this.db.appendTranscript(threadId, t.sessionId, tr.subpath, tr.entries.map((e) => rewriteCwd(e, exp.project.workspaceRoot, project.workspaceRoot)));
    }
    this.note(threadId, "info", exp.fromCopy
      ? `Continued here from this machine's copy, because ${exp.sourceMachineName} cannot be reached. This machine's ${level} chat is this conversation from now on. The files of the chat are still on ${exp.sourceMachineName}, in ${exp.project.workspaceRoot}.`
      : `Moved here from ${exp.sourceMachineName}. This machine's ${level} chat is this conversation from now on, and its files are in ${project.workspaceRoot}.`);
    if (lostSecrets.length) this.note(threadId, "warning", `This chat set ${lostSecrets.join(", ")} on ${exp.sourceMachineName}. A value never leaves the machine that holds it, so set them again here.`);
    this.emitShell({ kind: "thread.upserted", thread: this.db.getThread(threadId)! });
    return { threadId, projectId: project.id };
  }

  /** `chat.putFile`: one file into the chat's directory, for `importChat`. */
  putChatFile(threadId: string, path: string, bytes: string): { path: string; size: number } {
    const t = this.db.getThread(threadId);
    if (!t) throw new EngineError("not_found", "thread not found");
    if (!isChatProject(this.db.getProject(t.projectId))) throw new EngineError("forbidden", "chat.putFile writes into the covey chat's directory only, and this thread is not the covey chat");
    const root = this.threadRoot(threadId);
    if (!root) throw new EngineError("not_found", "the covey chat has no directory");
    if (!path) throw new EngineError("bad_path", "name a file under the chat's directory");
    const data = Buffer.from(bytes, "base64");
    if (data.length > MAX_THREAD_FILE_BYTES) throw new EngineError("too_large", `${path} is ${data.length} bytes, and a move carries ${MAX_THREAD_FILE_BYTES} at most for one file`);
    const target = this.underRoot(root, path, path);
    if (target === root) throw new EngineError("bad_path", `${path} is the chat's directory, not a file`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
    return { path, size: data.length };
  }

  /** `thread.markMoved`: a client moved the thread, and the new one settles with the machine it came from. */
  handedOver(threadId: string, machineId: string, newThreadId: string): void {
    const from = this.db.getThread(threadId)?.continuedFrom;
    if (from && !from.settled) this.mutateThread(threadId, (x) => { x.continuedFrom = { ...from, settled: "moved" }; });
    this.unsettled.delete(threadId);
    this.markMoved(threadId, machineId, newThreadId);
  }

  private markMoved(threadId: string, machineId: string, newThreadId: string): void {
    const t = this.db.getThread(threadId);
    if (!t) return;
    // The work moves and its processes do not, so they stop here, as on an
    // archive. The session on the other machine is a new one and needs no
    // preface; the note is for the reader of this machine's copy.
    const procs = this.leftRunning(threadId);
    this.dropSession(threadId);
    void this.stopThreadProcesses(threadId, procs, "Moved");
    // The export carried the watch whole, so the other machine's daemon
    // polls it from the same cursor. This one must not poll it too.
    if (t.watch?.state === "watching") this.endWatch(t, "dropped", "The thread was moved to another machine, which watches from here on.");
    t.movedTo = { machineId, threadId: newThreadId };
    t.status = "idle";
    t.archivedAt = t.archivedAt ?? new Date().toISOString();
    this.putThreadAndEmit(t);
    // The work lives on the other machine now. The worktree here is given
    // back, the branch stays, and a thread that comes back gets a new one.
    void this.releaseWorktree(t, "Moved");
  }

  shutdown() {
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null; }
    if (this.watchTimer) { clearInterval(this.watchTimer); this.watchTimer = null; }
    this.copySync?.stop();
    for (const s of this.sessions.values()) s.stop();
    this.sessions.clear();
    // A shell is a process this daemon started, so it goes with the daemon.
    // Nothing waits on it: there is no transcript to flush and nothing to save.
    for (const term of this.terminals.values()) term.close();
    this.terminals.clear();
    // A `!` command goes the same way, and its item says so now: the exit
    // event would arrive after the daemon, and a block that says `running`
    // for good is a panel no client can put away.
    for (const run of this.shellRuns.values()) {
      run.detach();
      run.proc.close();
      const stored = this.db.getItem(run.item.id);
      if (stored?.kind === "shell") this.endShellItem(stored);
    }
    this.shellRuns.clear();
    this.touchedAt.clear();
    this.released.clear();
    for (const a of this.titling.values()) a.abort();
    this.titling.clear();
    // A chain still open is dropped rather than named: the query would outlive
    // the daemon, and the client derives a sentence for an unnamed chain (#149).
    for (const a of this.summarising.values()) a.abort();
    this.summarising.clear();
    this.chains.closeAll();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.authRetry.clear();
  }
}

/**
 * Run one call against a shell, and give its failures covey's own code.
 *
 * `terminal.ts` knows nothing of `EngineError` — it is a process and four
 * pipes — so without this every refusal it writes reached the client as
 * `internal`, which is the one code a client cannot act on.
 */
/**
 * What to add to a refusal that names a project this machine already holds.
 *
 * An archived project is painted inside a fold, so a reader told only that it
 * exists goes looking in the list it is not in. Name the archive and the key
 * that brings it back, rather than one word for two states (#132).
 */
function andWhere(q: Project): string {
  return q.archivedAt ? " — it is archived; press x on it in the sidebar to bring it back" : "";
}

function shellCall<T>(fn: () => T): T {
  try { return fn(); } catch (e) {
    if (e instanceof TerminalError) throw new EngineError(e.code, e.message);
    throw e;
  }
}

/**
 * One side of a shell's size, as the shell will be told it.
 *
 * Bounded both ways, because `COLUMNS` goes into the environment of every
 * command the shell runs: a zero makes some tools divide by it, and a client
 * that sent a million would have `git log --graph` build a line a megabyte
 * wide.
 */
function clampSize(v: number | undefined, fallback: number): number {
  if (v === undefined || !Number.isFinite(v)) return fallback;
  return Math.max(20, Math.min(1000, Math.floor(v)));
}

/** A whole number at or above `min`, or `null` for "no opinion". A client that
 *  sends nonsense gets the daemon's default rather than a broken limit. */
function clampSetting(v: number | null, min: number): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  return Math.max(min, Math.floor(v));
}

/**
 * What to record about who asked for a thread.
 *
 * The command wins. A caller that knows better than its own client name says
 * so — the TUI dispatches a run member over the same connection a person
 * types into, and that thread is machinery all the same.
 *
 * Otherwise the name the connection gave at `hello` decides: the TUI is the
 * client a person types into, so every other name is a program. That name is
 * self-declared and the daemon cannot check it, which makes this a hint for a
 * reader and never a permission. A connection that named nothing gets no
 * origin at all, so it behaves exactly as it did before this field existed.
 *
 * `parent` is the thread this one belongs under, already checked against the
 * database by the caller — the id the command named, or else the thread the
 * connection said it runs inside at `hello`. The `hello` half is the only way
 * an agent can put its own children under itself: nothing else on the wire
 * knows which thread a program speaks for. Whatever `explicit` says about a
 * parent is ignored here, because it is what the caller resolved.
 */
export function threadOrigin(explicit: ThreadOrigin | undefined, client: string, parent = "", remote?: ThreadOrigin["remoteParent"]): ThreadOrigin | undefined {
  const from = { ...(parent ? { parentThreadId: parent } : {}), ...(remote ? { remoteParent: remote } : {}) };
  if (explicit) {
    const { parentThreadId: _asked, remoteParent: _remote, ...rest } = explicit;
    const name = rest.client ?? client;
    // `parent` is the answer to what the command asked for, not a second
    // opinion beside it: the caller resolved the id the command named against
    // the threads this daemon holds, and an id that named nothing is gone.
    return { ...rest, ...(name ? { client: name } : {}), ...from };
  }
  if (!client && !parent && !remote) return undefined;
  // A connection that named a parent thread is a program by that fact alone:
  // the one client a person types into never names one.
  return { by: isUserClient(client) ? "user" : "agent", ...(client ? { client } : {}), ...from };
}

/** Whether covey still owns this thread's title. Threads from before
 *  `titleAuto` existed are read through the sentinel it replaced. */
function titleIsAuto(t: Thread): boolean {
  return titleSourceOf(t) === "auto";
}

/**
 * Who owns a new thread's title. A title the command named is the creator's:
 * nobody typed it, so it carries none of a rename's promise, and an issue the
 * thread takes later may replace it — but not an issue named in the same
 * `thread.create`, because the creator chose the title beside it.
 */
function createdTitle(title: string | undefined): Pick<Thread, "titleAuto" | "titleSource"> {
  return title === undefined ? { titleAuto: true, titleSource: "auto" } : { titleAuto: false, titleSource: "creator" };
}

/** Who named the thread (#51). A thread from before `titleSource` is read
 *  through `titleAuto`, and one from before that through the sentinel
 *  `titleAuto` replaced. A title that is not covey's own reads as the
 *  user's, because that was the promise `titleAuto: false` made. */
function titleSourceOf(t: Thread): TitleSource {
  if (t.titleSource) return t.titleSource;
  return (t.titleAuto ?? t.title === "New thread") ? "auto" : "user";
}

/** Rewrite the session's recorded cwd so the SDK resumes against the new path. */
function rewriteCwd(entry: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
  if (from === to) return entry;
  const e = { ...entry };
  if (e.cwd === from) e.cwd = to;
  return e;
}

export type { PermissionMode };

/** A merge method a client named, or the fallback. Nonsense is the fallback. */
/**
 * How many reviewers `thread.openPullRequest` starts.
 *
 * Omitted means one: a change that nobody reads is the case this feature
 * exists to end, so the review is what happens unless the caller says
 * otherwise. `0` is that otherwise, and is the `--no-review` flag.
 */
function reviewCount(v: number | undefined): number {
  if (v === undefined) return DEFAULT_REVIEWS;
  if (!Number.isFinite(v)) return DEFAULT_REVIEWS;
  return Math.min(MAX_REVIEWS, Math.max(0, Math.floor(v)));
}

function mergeMethodOf(v: unknown, fallback: MergeMethod): MergeMethod {
  return v === "merge" || v === "squash" || v === "rebase" ? v : fallback;
}

/** Two menus are the same when they hold the same commands in the same order. */
function sameCommands(a: SlashCommandInfo[], b: SlashCommandInfo[]): boolean {
  return a.length === b.length && a.every((c, i) => c.name === b[i]!.name && c.description === b[i]!.description && c.argumentHint === b[i]!.argumentHint);
}

/** The provider fields of a new thread: an ACP agent when one is named (#250). */
function providerOf(agent: string | undefined): Pick<Thread, "provider" | "agent"> {
  return agent !== undefined ? { provider: "acp", agent } : { provider: "claude" };
}

/** What one poll hands to `deliverPoll`: the facts it read and the findings it made. */
interface PollRun {
  fresh: Thread;
  live: PullRequestWatch;
  facts: NonNullable<Awaited<ReturnType<Forge["pullRequestByNumber"]>>>;
  events: WatchEvent[];
  ready: ReturnType<typeof mergeReadiness>;
  wasReady: boolean;
  role: WatchRole;
  p: Project;
  nowIso: string;
  cwd: string;
  /** The lines a `handles` run that did not handle its event puts at the head of the turn, after the heading. */
  lead?: string | null;
}

/**
 * The turn's text with a decision's line put under its heading. The heading
 * stays first, because an agent and the TUI both read a turn by it.
 */
export function withLead(text: string, lead: string | null | undefined): string {
  if (!lead) return text;
  const nl = text.indexOf("\n");
  return nl === -1 ? `${text}\n\n${lead}` : `${text.slice(0, nl)}\n\n${lead}${text.slice(nl)}`;
}

/** What the acts of one poll read beside the events, and what `settlePoll` decided for them. */
interface PollShared extends Shared {
  /** The findings the one turn of the batch is about: the batch less what the budget held back. */
  tell: WatchEvent[];
  text: string;
  ctx: NewsContext | null;
  end: Extract<WatchEvent, { kind: "merged" | "closed" }> | undefined;
  finished: boolean;
  reviewerSpent: boolean;
  budgetNotes: NoteLine[];
}

/** Whether a turn of the thread is running or starting: the merge waits for it. */
function turnRunning(t: Thread): boolean {
  return t.latestTurn?.state === "running" || t.status === "running" || t.status === "starting";
}

/** A model's `why` may echo what it was sent. The key is never in a note. */
function redactKey(text: string, key: string): string {
  return key ? text.split(key).join("[secret]") : text;
}

/** The decision model after a patch: the fields given change, the rest stay. */
/** A threshold out of range is refused by name, never moved into range. */
function thresholdPatch(next: unknown, cur: number | undefined): { threshold?: number } {
  // `null` clears the field, so the record follows the default if it moves.
  if (next === null) return {};
  if (next !== undefined && decisionThresholdOf(next) === null) {
    throw new EngineError("bad_setting", `the threshold of the decision model must be a number from ${DECISION_THRESHOLD_MIN} to 1, not ${String(next)}`);
  }
  const t = decisionThresholdOf(next) ?? decisionThresholdOf(cur);
  return t !== null ? { threshold: t } : {};
}

export function mergeDecisions(cur: DecisionSettings | null | undefined, patch: DecisionPatch): DecisionSettings {
  const base: DecisionSettings = cur ?? { provider: "typesafe", baseUrl: "", model: "", secret: "JEV_API_KEY" };
  return {
    provider: DECISION_PROVIDERS.includes(patch.provider as DecisionProvider) ? patch.provider as DecisionProvider : base.provider,
    baseUrl: typeof patch.baseUrl === "string" ? patch.baseUrl.trim().replace(/\/+$/, "") : base.baseUrl,
    model: typeof patch.model === "string" ? patch.model.trim() : base.model,
    secret: typeof patch.secret === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(patch.secret.trim()) ? patch.secret.trim() : base.secret,
    ...thresholdPatch(patch.threshold, base.threshold),
  };
}
