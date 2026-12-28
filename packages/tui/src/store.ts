import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { RpcMethodName, DecisionPatch, RpcMethods, BuildInfo, PeerMachine, MachineInfo, Project, RepoInfo, Run, RunIssue, RunMember, RunMemberPatch, RunMemberState, RunTask, SecretScope, SecretWrite, Thread, TimelineItem, SavedMachine, ShellEvent, ThreadEvent, ThreadSnapshot, PermissionMode, TurnDiff, ProjectGit, RemoteBranches, MachineUpdate, ClaudeInstall, ClaudeInstallRun, MachineSource, MachineSettings, ThreadCommands, PathEntry, UsageGroupBy, UsageReport, UsageTotals, TerminalEvent, SetupRow, PanelView } from "@covey/protocol";
import { asLod, chatLevel, DEFAULT_LOD, DEFAULT_PORT, isChatProject, isFinalMemberState, LOD_LABEL, LOD_ORDER, threadIsBusy, threadIsHidden, threadNeedsPerson, threadShownStatus, type Lod } from "@covey/protocol";
import WebSocket from "ws";
import { DEFAULT_FLEET, MachineClient, chatOpenCall, chatOpenError, chatProjectOf, chatThreadOf, type ChatScope, moveChat, planChatMove, type ChatCall, type ChatMovePlan, type ChatSide, cleanFleet, coveyCommand, liveShellRun, RunSizing, shellCommand, fleetKey, fleetOf, fleetScope, isDefaultFleet, projectPool, sortFleets, threadNews, type ClientOptions, type ConnState } from "@covey/client";
import { DEFAULT_BRIEF, allocatePorts, allocateResources, memberSlug, placeTasks, rankMachines, renderBrief, withIssueTitles, type PlacementMachine } from "./run.js";
import { loadConfig, saveConfig, type TuiConfig } from "./config.js";
import { keepTagged, type TaggedAttachment } from "./attachments.js";
import { expandPastes, failedLine, mergeDraft, Outbox, sendableAttachments, unsentLine, type LocalMessage, type PastedText } from "@covey/client";

import { modelApplyNotice, type ModelScope, type ScopeFacts } from "@covey/client";
import { CONTINUE_WAIT_MS, continuedLine, findCopy, foldCopy, machineIsAway, waitingLine, type HeldCopy } from "@covey/client";
import { threadModel } from "@covey/protocol";
import { ViewCache } from "./viewCache.js";
import { Frames, type FrameOptions } from "./frames.js";
import type { ScrollAnchor } from "./scroll.js";
import { DEFAULT_THEME, THEMES, asThemeId, setTheme, themeFor, themeId } from "./theme.js";
import { AnsiLog } from "./ansi.js";
import { TermScreen } from "./termScreen.js";
import { TERMINAL_HISTORY, TERMINAL_ROWS, echoLine } from "./shell.js";
import { cutTo } from "./width.js";

/**
 * How many timeline items a thread opens with when the reader means it. Big
 * enough that scrolling back through a turn or two needs no round trip.
 */
export const FULL_PAGE = 300;
/** A page of scrollback, once the reader has hit the top of what is loaded. */
export const OLDER_PAGE = 200;
/**
 * A preview's first page, in items, for a transcript pane `height` lines tall.
 * An item is at least one line, so a page of `height` items always fills the
 * pane; in practice items run several lines each and it fills it many times
 * over. When it does not — a run of one-line items — App notices the short
 * layout and asks for another page.
 */
export function previewPage(height: number) { return Math.max(10, Math.min(FULL_PAGE, height)); }

export interface MachineState {
  key: string;
  saved: SavedMachine;
  conn: ConnState;
  error: string | null;
  info: MachineInfo | null;
  projects: Map<string, Project>;
  threads: Map<string, Thread>;
  /**
   * The runs this daemon stores. A run's members may be threads on other
   * machines; this is only where the record lives, because a run outlives the
   * client that started it.
   */
  runs: Map<string, Run>;
  /** The update in flight on that machine, or the last one it reported. */
  update: MachineUpdate | null;
  /** The Claude Code change in flight there, or the last one it reported. */
  claudeInstall: ClaudeInstallRun | null;
  /** Every panel that machine holds, as its last `panel.updated` said (#249). Absent until it says. */
  panels?: PanelView[];
  /** The copy of this machine that another one holds, while this one is away. */
  copy?: HeldCopy;
  /** We asked the daemon to restart, so the drop that follows is expected. */
  restarting: boolean;
  /**
   * A fleet the reader asked this machine to join, which it has not been told
   * about yet.
   *
   * A machine declares its own fleet, so moving one is a `machine.settings`
   * write on that daemon — and the machine the reader just typed the address
   * of is not connected yet. This holds the intent until its first `hello`,
   * and is cleared the moment it is sent. Memory only: it is one dial long,
   * and a client that was restarted in the middle has nothing to promise.
   */
  joining?: string;
}

export interface ThreadView {
  machine: string;
  threadId: string;
  thread: Thread | null;
  items: Map<string, TimelineItem>;
  loading: boolean;
  error: string | null;
  /** Older items exist before the earliest loaded one. */
  hasMore: boolean;
  loadingOlder: boolean;
  /** The items came from the copy of a machine that is away, so nothing streams into them. */
  fromCopy?: boolean;
  /**
   * The thread seq these items are synced to: the snapshot's seq, then the seq
   * of the last event applied. A revisit resubscribes from it, so the daemon
   * sends only what changed. Zero until the first snapshot lands.
   */
  seq: number;
  /**
   * The `/` menu the daemon reported for this thread. `null` means the daemon
   * does not know yet — the thread has never run a session — which the menu
   * says rather than showing an empty list.
   */
  commands: ThreadCommands;
  /**
   * Directories read for the `@` menu, keyed by their path relative to the
   * thread's working directory (`""` is that directory). One request per
   * directory, not per keystroke: the filtering happens here.
   */
  dirs: Map<string, DirListing>;
}

export interface DirListing {
  entries: PathEntry[];
  loading: boolean;
  /** The directory holds more names than the daemon was willing to send. */
  truncated: boolean;
  error: string | null;
}

export type Focus = "sidebar" | "composer";

/**
 * One file `covey show` put in a conversation (#163).
 *
 * The thread comes off the timeline item and not off the open view, because
 * `/file` serves one thread's own store and nothing else.
 */
export interface MediaRef {
  threadId: string;
  /** The path on the daemon's machine, as the timeline item carries it. */
  path: string;
  name: string;
}

export type Overlay =
  | { kind: "help" }
  | { kind: "palette" }
  | {
      kind: "pick";
      title: string;
      options: PickOption[];
      /** `checked` is the state of `toggle`, if the pick has one. */
      onPick: (id: string, checked: boolean) => void;
      filter?: boolean;
      /** Label for a checkbox row under the list, flipped with tab. */
      toggle?: string;
      /**
       * A pick of many: space marks a row, and enter hands the marked ids to
       * `onMany` in place of a call to `onPick`. `marked` starts as given, so
       * a pick can open with the usual answer already chosen.
       */
      many?: { marked: Set<string>; onMany: (ids: string[]) => void };
      /**
       * Where esc goes. Without it esc closes everything, which throws the
       * reader out of the run panel they opened the pick from.
       */
      onCancel?: () => void;
    }
  /** `onCancel` lets esc go back where the input came from instead of closing
   *  everything — the folder prompt returns to the directory it was opened on. */
  /** `mask` paints a bullet per character: a secret being typed or pasted must
   *  not stand on the screen (#126). */
  | { kind: "input"; title: string; placeholder?: string; initial?: string; mask?: boolean; onSubmit: (v: string) => void; onCancel?: () => void }
  /**
   * Live progress of `machine.update`, or of a Claude Code change when
   * `claude` is set; closing it leaves the work running.
   *
   * One kind for both because the two records are the same shape — steps, a
   * state and an error — and a second view would be the same twenty lines
   * waiting to drift from these.
   */
  | { kind: "update"; machine: string; claude?: boolean }
  /**
   * A picture from `covey show`, painted over the transcript (#163).
   *
   * The state is a three-way rather than a flag, because each of the three is a
   * different thing on the screen: a line saying covey is fetching, the rows the
   * terminal paints the picture over, and the sentence saying which of the four
   * things went wrong. `id`, `cols` and `rows` are the terminal's own: the
   * picture is already in the terminal by the time they are set, and `app/model.ts`
   * forgets it again when this overlay closes.
   */
  | {
      kind: "media";
      /**
       * Every file `covey show` put in this conversation, in transcript order,
       * so the arrow keys walk them (#165). Frozen when the preview opens: a
       * reader looks at what was on the screen when they clicked, and a list
       * that grew under them would move the picture they were pointing at.
       */
      files: MediaRef[];
      /** Which of `files` is on the screen. */
      at: number;
      view:
        | { kind: "loading" }
        | { kind: "ready"; id: number; cols: number; rows: number; poster: boolean }
        | { kind: "error"; message: string };
    }
  /** Token and estimated-cost totals, asked of every connected machine. */
  | {
      kind: "usage";
      /** Index into `USAGE_WINDOWS`. */
      window: number;
      groupBy: UsageGroupBy;
      loading: boolean;
      reports: UsageReport[];
      /** Machines that could not answer, with the reason. */
      errors: { machine: string; message: string }[];
    }
  /**
   * A run and its members: task, thread, machine, branch, pull request, state.
   * `machine` is the machine that *stores* the run, not where its members work.
   */
  /**
   * The environment of a project or of one thread (#126): the names it holds.
   * A value is never read back — there is nothing to read it from — so this
   * panel adds, replaces and removes, and paints names alone.
   *
   * `targets` is every machine and owner a change is written to. A project row
   * spans its whole pool, because the same repository on two machines should
   * work the same on both.
   */
  | {
      kind: "secrets";
      scope: SecretScope;
      title: string;
      targets: SecretTarget[];
    }
  | {
      kind: "run";
      machine: string;
      runId: string;
      /** Members the operator has marked, for "send to these". */
      marked: Set<string>;
      /** What the run is doing right now — dispatching, reading pull requests. */
      busy: string | null;
    };

/** One record a secrets panel writes to: a project or a thread, on one machine. */
export interface SecretTarget { machine: string; ownerId: string }

/**
 * The names the secrets panel paints: the union over every machine it writes
 * to, sorted.
 *
 * A union, not one machine's list, because two machines of a pool can drift —
 * a project added to a second machine after the first was given its keys. The
 * panel shows every name, and a change goes to every machine, which is how the
 * two come back together.
 */
export function secretPanelKeys(state: AppState, ov: Extract<Overlay, { kind: "secrets" }>): string[] {
  const keys = new Set<string>();
  for (const t of ov.targets) {
    const m = state.machines.get(t.machine);
    const rec = ov.scope === "project" ? m?.projects.get(t.ownerId) : m?.threads.get(t.ownerId);
    for (const k of rec?.secretKeys ?? []) keys.add(k);
  }
  return [...keys].sort();
}

export interface PickOption {
  id: string;
  label: string;
  hint?: string;
  /**
   * A few of the colours this row stands for, painted as blocks in front of
   * the label. The theme picker uses it: a name tells a reader nothing about a
   * palette they have not seen, and five blocks tell them most of it.
   */
  swatch?: string[];
  /**
   * Other words that find this row, which `filterOptions` searches and nothing
   * paints.
   *
   * The command palette is long, so a reader reaches a row by typing a word
   * for it rather than by reading the list. The word they type is their own:
   * the secrets panel is the environment to one reader, the keys to another
   * and the variables to a third, and a label that said all three would be a
   * label nobody can read. So the label says one thing and this says the rest.
   */
  keywords?: string[];
}

export interface Notice { text: string; tone: "info" | "warning" | "error" | "success"; at: number; }

/** The newest message of the open thread that did not send, if any. */
export function failedSendOf(state: AppState): LocalMessage | undefined {
  const v = state.view;
  if (!v) return undefined;
  return [...state.outbox.of(v.machine, v.threadId)].reverse().find((m) => m.state === "failed" || m.state === "waiting");
}

export interface AppState {
  machines: Map<string, MachineState>;
  order: string[]; // machine keys in display order
  selected: { machine: string; threadId: string } | null;
  view: ThreadView | null;
  focus: Focus;
  sidebarCollapsed: boolean;
  /**
   * Paint the threads covey hides from the reader (`Thread.hidden`): its
   * automated reviewers. Off by default, and a device preference like the
   * theme — `prefs.showHidden`, carried in no command.
   *
   * It never hides a thread that needs a person; that is `threadIsHidden`, and
   * the reason the switch is safe to leave off.
   */
  showHidden: boolean;
  /** Fold keys → open. A project folds by its group key (`ProjectGroup.key`),
   *  a run by `runKey`, a thread group by `threadGroupKey`, the machines
   *  section by `MACHINES_KEY`. */
  expanded: Record<string, boolean>;
  /**
   * Transcript rows the reader changed from what `lod` gives them (#149).
   *
   * A *toggle*, not a list of open rows: at `full` every call starts open, so
   * a key in here shuts one. Per session, never persisted — which row you
   * opened five days ago is not a preference.
   */
  toggledRows: Set<string>;
  /** ctrl+o: how much of a transcript is open before the reader taps (#149). */
  lod: Lod;
  overlay: Overlay | null;
  notice: Notice | null;
  scrollFromBottom: number; // lines scrolled up from bottom (0 = follow)
  /**
   * The line under the top row when the reader scrolled, so a reply that
   * grows below it does not move the screen (`scroll.ts`). Null at the bottom.
   */
  scrollAnchor: ScrollAnchor | null;
  drafts: Map<string, string>;
  /**
   * The messages the reader sent that the daemon has not put in the
   * transcript yet (`Outbox` in `@covey/client`). The transcript paints them,
   * marked, until the daemon's own item takes their place. It changes in
   * place, so a memo reads `outbox.rev`.
   */
  outbox: Outbox;
  /** Files dropped into the composer, per thread, pending the next send. */
  pendingAttachments: Map<string, TaggedAttachment[]>;
  /**
   * Text pasted into the composer and held aside as a chip, per thread.
   *
   * The draft holds `[pasted 40 lines]` and this holds the forty lines;
   * `sendMessage` puts them back. Beside the attachments and not inside them,
   * because nothing of a paste is a file: it carries no bytes to the wire, it
   * has no size cap, and it goes into the text itself.
   */
  pendingPastes: Map<string, PastedText[]>;
  tick: number;
  /** Diff panel replacing the transcript. */
  diffView: { threadId: string; loading: boolean; diff: TurnDiff | null; scroll: number } | null;
  /**
   * The thread's shell, replacing the transcript (#10).
   *
   * Held open across a close: shutting the panel sets `open` to false and
   * keeps everything else, because the shell on the daemon is still running
   * and the reader who comes back wants the screen they left. Only `endShell`
   * clears it.
   *
   * `log` is an `AnsiLog` and is *mutated*, never replaced — a build writes
   * hundreds of chunks and a copy per chunk is a copy too many. `logGen` is
   * what React watches instead, the rule `ItemLines` follows for the
   * transcript.
   */
  terminal: {
    machine: string;
    threadId: string;
    terminalId: string;
    open: boolean;
    cwd: string;
    shell: string;
    busy: boolean;
    exitCode: number | null;
    log: AnsiLog;
    logGen: number;
    /** The line being typed, and where the caret sits in it. */
    draft: string;
    caret: number;
    /** Lines scrolled up from the bottom; 0 follows the output. */
    scroll: number;
    /** What the reader has run here, newest last, and where ↑ has walked to. */
    history: string[];
    historyAt: number | null;
    /** The shell ended, so the panel says so instead of taking a command. */
    ended: boolean;
  } | null;

  /**
   * The `!` command this client started and that still runs: its live screen.
   *
   * The item on the thread is what every client paints; this is the stream
   * of bytes behind it, which only a terminal can show. `screen` is mutated
   * and `gen` is what React watches, the rule `terminal.log` follows.
   * `shown` is the reader's own choice, and `null` follows the daemon's
   * `panel` — so a password prompt takes the pane by itself, and ctrl+`
   * puts it away or brings it back.
   */
  run: {
    machine: string;
    threadId: string;
    terminalId: string;
    itemId: string;
    command: string;
    screen: TermScreen;
    gen: number;
    shown: boolean | null;
  } | null;
  /** Threads that changed state while not on screen: `${machine}:${threadId}` → reason. */
  attention: Map<string, "approval" | "done" | "error">;
  /** Mouse text selection, scoped to one pane. */
  selection: Selection | null;
  /**
   * Set when the user asked to relaunch this client. The app unmounts and
   * `runTui` hands the request back to the CLI, which does the work — a
   * process cannot rebuild and re-exec itself from inside its own event loop.
   */
  relaunch: RelaunchRequest | null;
  /**
   * A setup checklist to offer (#252): the store reads it, and the app opens
   * the pick, because a pick belongs to the app's overlay state. The app
   * clears it as it opens the pick.
   */
  setup?: { machine: string; rows: SetupRow[] } | null;
  /** The build this client runs, to compare with each machine's. */
  clientBuild: BuildInfo | null;
  /** A build newer than the one this client loaded now sits on disk. */
  clientStale: boolean;
}

export interface RelaunchRequest {
  /** Pull and rebuild the client's checkout before coming back. */
  update: boolean;
  /** Also restart the local daemon, which ends the turns it is running. */
  restartDaemon: boolean;
}

/** How often the client asks whether a newer build has landed on disk. */
const BUILD_POLL_MS = 30_000;

/** How often the spinner turns, while there is anything to turn. */
const SPIN_MS = 700;

/**
 * How often an otherwise idle client re-renders anyway.
 *
 * The sidebar and the summaries date every thread with `relTime`, which reads
 * `Date.now()` at render time, so a client that never renders shows the time a
 * thread was last spoken to frozen at whatever it read when the last event
 * arrived: a turn that finished a minute ago still says "now", and there is no
 * heartbeat on the machine socket to disturb it. `relTime` is minutes below an
 * hour, so this only has to be finer than a minute — three renders a minute
 * rather than eighty-six, and none of the 700 ms ones an idle client used to
 * pay for.
 */
const CLOCK_MS = 20_000;

export interface StoreOptions {
  /** The checkout this client runs from, as worked out by the CLI. */
  source?: MachineSource | null;
  /** The build this client runs, so the sidebar can flag a machine behind it. */
  build?: BuildInfo | null;
  /**
   * Newest mtime of the files this client was loaded from, in milliseconds.
   * Polled rather than read once: a client goes stale while it runs. Somebody
   * rebuilds in another terminal, this process keeps the code it loaded, and
   * every keybinding stays at the old behaviour with nothing to show for it.
   */
  watchBuild?: () => number;
  /** How often to ask. Only a test needs to move it. */
  buildPollMs?: number;
  /** False when nothing can relaunch us (the TUI was not started by the CLI). */
  canRelaunch?: boolean;
  /** Carried over from the process we were relaunched from. */
  notice?: { text: string; tone: Notice["tone"] };
  /** Passed to every MachineClient. Only a test moves the retry backoff. */
  client?: ClientOptions;
  /** How often the screen may go out. Only a test moves the frame budget. */
  frames?: FrameOptions;
  /** How often an idle client refreshes its relative times. Only a test moves it. */
  clockMs?: number;
}

/**
 * A selection anchored to *line indices*, not screen rows, so scrolling during
 * or after a drag does not move it. `pane` is what makes the selection
 * context-sensitive: a drag that starts in the transcript can never extend into
 * the sidebar.
 *
 * The composer is a pane here too (#3). Its lines are the wrapped rows of the
 * draft. The sidebar and the summary are not: see `handlePress` in
 * `app/pointer.ts` for why.
 */
export interface Selection {
  pane: "transcript" | "diff" | "terminal" | "composer";
  anchor: { line: number; col: number };
  head: { line: number; col: number };
  dragging: boolean;
}

/** Normalised [start, end] of a selection, in reading order. */
/**
 * Is this thread doing something a reader would watch?
 *
 * One predicate, because two places need the same answer and a disagreement
 * between them is invisible: `Store.animating` decides whether the spinner
 * ticks at all, and the components decide whether to draw something that
 * spins. A thread the first calls still and the second draws moving is a
 * spinner frozen mid-turn, which reads exactly like an agent that has died.
 *
 * `status` and `latestTurn.state` are separate facts and this takes both.
 * A daemon that has a turn running says so on the turn before the session
 * settles into `running`, and `noticeRunProgress` already treats the two as
 * independent; leaning on either alone leaves a gap where the screen moves and
 * the clock behind it does not.
 */
export { threadIsBusy };

/**
 * Which pane is in the one place the transcript lives.
 *
 * Ink cannot paint under `position="absolute"`, so a pane here replaces the one
 * beside it — and that place is a single place, which five things now want.
 * This is the one answer, read by the painter, by the key handler, by the
 * scroll and by the mouse hit test.
 *
 * It exists because the first draft of the shell let each of them read its own
 * ordering of the same `?:` chain, and they disagreed: with the diff panel and
 * the shell both open the diff painted, the shell took the keyboard, and
 * `hitTest` answered the diff again — so `j` went into a draft nobody could
 * see, the diff's own keys were unreachable, and `esc` hid a pane that was not
 * on the screen. Three orderings of one decision is a defect waiting for the
 * next pane; one ordering cannot disagree with itself.
 *
 * `toggleDiff` and `toggleTerminal` each put the other away, so two of these
 * are never set at once and the order below is braces rather than belt. It is
 * still the order, and it puts the shell over the diff because the shell is
 * the pane that takes typing.
 */
export type Pane = "overlay" | "run" | "terminal" | "diff" | "summary" | "transcript";

export function paneOf(state: Pick<AppState, "overlay" | "terminal" | "diffView"> & Partial<Pick<AppState, "run" | "view">>, summary: boolean): Pane {
  if (state.overlay) return "overlay";
  // Over the shell, because a program waiting at a password prompt is the
  // one pane that cannot wait for the reader to find it.
  if (runShown(state)) return "run";
  if (state.terminal?.open) return "terminal";
  if (state.diffView) return "diff";
  return summary ? "summary" : "transcript";
}

/**
 * Whether the `!` command's screen holds the pane: the command still runs,
 * in the thread on screen, and either the reader asked for it or the daemon
 * says the program needs it.
 */
export function runShown(state: Partial<Pick<AppState, "run" | "view">>): boolean {
  const run = state.run;
  if (!run || !state.view || state.view.threadId !== run.threadId || state.view.machine !== run.machine) return false;
  const item = state.view.items.get(run.itemId);
  if (item && (item.kind !== "shell" || item.status !== "running")) return false;
  return run.shown ?? (item?.kind === "shell" && item.panel);
}

/** The screen a `!` command gets: the main pane less its padding and its one header row. */
export function runPaneSize(mainW: number, transcriptH: number): { cols: number; rows: number } {
  return { cols: Math.max(20, mainW - 2), rows: Math.max(2, transcriptH - 1) };
}

export function selectionBounds(s: Selection): { from: { line: number; col: number }; to: { line: number; col: number } } {
  const { anchor, head } = s;
  const backwards = head.line < anchor.line || (head.line === anchor.line && head.col < anchor.col);
  return backwards ? { from: head, to: anchor } : { from: anchor, to: head };
}

/** True when the selection covers no characters at all. */
export function selectionIsEmpty(s: Selection): boolean {
  const { from, to } = selectionBounds(s);
  return from.line === to.line && from.col === to.col;
}

type Listener = () => void;

/**
 * How long a call that may clone a repository gets: the daemon's own budget
 * for a clone, plus a little for the answer to cross the network.
 */
const CLONE_WAIT_MS = 10 * 60_000 + 10_000;

/** The daemon gives the repository list fifty seconds; the client waits a little longer. */
const REPO_LIST_WAIT_MS = 60_000;

/** How long a repository list stays good. */
const REPO_CACHE_MS = 60_000;

export class Store {
  state: AppState;
  private listeners = new Set<Listener>();
  private clients = new Map<string, MachineClient>();
  /** Threads the reader has already opened, ready to paint again. */
  private viewCache = new ViewCache();
  /**
   * The size the shell panel last had, which is the `COLUMNS` and `LINES` a
   * shell is started with. Kept here and not in `AppState` because the shell
   * is told it rather than painted from it, and App already owns `size`.
   */
  private termCols = 80;
  private termRows = 24;
  private runCols = 80;
  private runRows = 24;
  private config: TuiConfig;
  private noticeTimer: NodeJS.Timeout | null = null;

  /** The checkout this client runs from; null when it is not a git checkout. */
  readonly clientSource: MachineSource | null;
  readonly canRelaunch: boolean;
  private buildTimer: NodeJS.Timeout | null = null;
  private clientOpts: ClientOptions;
  /** Drives `state.tick`, which animates the spinner and dates the rows. */
  private tickTimer: NodeJS.Timeout | null = null;
  private readonly clockMs: number;
  /** When the tick last fired, so an idle client can fire it rarely. */
  private lastTick = Date.now();
  /**
   * What decides when the screen may go out. A change the reader made paints
   * at once; a change a machine sent waits for a frame, so a turn streaming
   * through eight agents costs one paint rather than eight. See `frames.ts`.
   */
  private frames: Frames;

  constructor(machines: SavedMachine[], opts: StoreOptions = {}) {
    this.config = loadConfig();
    // Before the first paint, and before any component has read a colour: the
    // palette is one object, so a theme set later would repaint anyway, but
    // arriving in the reader's own colours is the point of storing it.
    setTheme(asThemeId(this.config.prefs.theme) ?? DEFAULT_THEME);
    this.clientSource = opts.source ?? null;
    this.canRelaunch = opts.canRelaunch ?? false;
    // The `ws` package, for its handshake timeout: a host that swallows the
    // handshake instead of refusing it would otherwise hold a dial for ever.
    this.clientOpts = { dial: (url) => new WebSocket(url, { handshakeTimeout: 8000 }), ...(opts.client ?? {}) };
    this.state = {
      machines: new Map(), order: [], selected: null, view: null, focus: "sidebar",
      sidebarCollapsed: this.config.prefs.sidebarCollapsed ?? false,
      showHidden: this.config.prefs.showHidden ?? false,
      expanded: this.config.prefs.expanded ?? {}, toggledRows: new Set(),
      lod: startingLod(this.config.prefs), overlay: null, notice: null,
      scrollFromBottom: 0, scrollAnchor: null, drafts: new Map(), outbox: new Outbox(), pendingAttachments: new Map(), pendingPastes: new Map(), tick: 0, diffView: null, terminal: null, run: null, attention: new Map(),
      selection: null, relaunch: null, setup: null,
      clientBuild: opts.build ?? null, clientStale: false,
    };
    this.frames = new Frames(() => { for (const l of this.listeners) l(); }, opts.frames);
    this.clockMs = opts.clockMs ?? CLOCK_MS;
    for (const m of machines) this.addMachine(m, false);
    // The spinner turns at `SPIN_MS` while there is anything to turn, and at
    // `CLOCK_MS` when there is not — slowly, because a tick is a repaint of the
    // whole screen, and quickly enough that the relative times stay true. See
    // `animating` and `CLOCK_MS`.
    this.tickTimer = setInterval(() => {
      const now = Date.now();
      if (!this.animating() && now - this.lastTick < this.clockMs) return;
      this.lastTick = now;
      this.setFromMachine({ tick: this.state.tick + 1 });
    }, SPIN_MS);
    this.tickTimer.unref();
    if (opts.watchBuild) this.watchOwnBuild(opts.watchBuild, opts.buildPollMs ?? BUILD_POLL_MS);
    if (opts.notice) this.notify(opts.notice.text, opts.notice.tone);
  }

  /**
   * Watch the files this client was loaded from. A file with a later mtime than
   * the one we started with means the build on disk is not the build we run —
   * and nothing else in the process can tell, because the code is in memory.
   * One report is enough, so the timer stops on the first.
   */
  private watchOwnBuild(read: () => number, every: number) {
    const at = read();
    if (at <= 0) return;
    this.buildTimer = setInterval(() => {
      if (read() <= at) return;
      this.stopWatchingBuild();
      this.set({ clientStale: true });
      this.notify("a newer build is on disk — this client still runs the old one. ctrl+k → \"Update covey\"", "error");
    }, every);
    this.buildTimer.unref();
  }

  private stopWatchingBuild() {
    if (this.buildTimer) { clearInterval(this.buildTimer); this.buildTimer = null; }
  }

  /** Quit in a way the CLI reads as "come back", optionally rebuilt first. */
  requestRelaunch(req: RelaunchRequest) {
    if (!this.canRelaunch) { this.notify("this client cannot relaunch itself — start it with `covey`", "error"); return; }
    this.notify(req.update ? "updating and relaunching…" : "relaunching…");
    this.set({ relaunch: req });
  }

  subscribe = (l: Listener) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  getState = () => this.state;

  private set(patch: Partial<AppState>) {
    this.state = { ...this.state, ...patch };
    this.frames.now();
  }
  private touch() { this.set({}); }

  /**
   * The same, for a change that arrived from a daemon rather than from the
   * hands at the keyboard. It lands in the state immediately — anything that
   * renders after this sees it — but the screen waits for a frame, so a flood
   * of timeline events cannot spend the loop the typist needs.
   */
  private setFromMachine(patch: Partial<AppState>) {
    this.state = { ...this.state, ...patch };
    this.frames.soon();
  }
  private touchFromMachine() { this.setFromMachine({}); }

  /**
   * Ink painted — for a frame this asked for, or for a keystroke or a resize it
   * did not. Either way the next frame is measured from here. `index.tsx` wires
   * Ink's `onRender` to it.
   */
  painted = () => { this.frames.painted(); };

  /**
   * Is anything on the screen moving? Only three things animate, and all three
   * are driven by `tick`: the dot beside a busy thread (`statusColor`), the
   * activity row under a running turn (`activityLine`), and the spinner on an
   * update's running step (`StepRow`). With none of them there, a tick is a
   * repaint of a screen identical to the one already up — which an idle client
   * used to pay for every 700 ms, for as long as it was left open.
   *
   * `threadIsBusy` is shared with the components rather than restated here,
   * because the two halves have to mean the same thing: a thread this calls
   * still and a component draws moving is a spinner that never advances, and a
   * reader cannot tell that from an agent that has died.
   */
  private animating(): boolean {
    for (const ms of this.state.machines.values()) {
      if (ms.update?.steps.some((st) => st.status === "running")) return true;
      for (const t of ms.threads.values()) if (threadIsBusy(t)) return true;
    }
    return false;
  }

  // ---- machines ------------------------------------------------------------

  /**
   * Dial a machine and keep it. `joining` names the fleet the reader added it
   * to; the machine is told at its first `hello`, because a fleet is the
   * machine's own setting and not this client's note about it.
   */
  addMachine(saved: SavedMachine, persist = true, joining?: string) {
    if (this.clients.has(saved.url)) return;
    const ms: MachineState = { key: saved.url, saved, conn: "connecting", error: null, info: null, projects: new Map(), threads: new Map(), runs: new Map(), update: null, claudeInstall: null, restarting: false, ...(joining ? { joining } : {}) };
    this.state.machines.set(saved.url, ms);
    this.state.order.push(saved.url);
    // Everything a machine reports goes through `touchFromMachine`, and
    // nothing else does. That is the line the frame budget is drawn on: a
    // daemon can talk as fast as it likes and the screen still goes out at a
    // frame rate, while a key the reader pressed still paints on the spot.
    // An update's step output streams the same way a reply does, which is why
    // `machineUpdate` is on this side of it too.
    const client = new MachineClient(saved, {
      state: (s, err) => {
        // A machine that is off reports the same state over and over. Painting
        // the whole sidebar for a row that did not change is what made a dead
        // machine cost the same as a busy one (issue #68).
        const changed = ms.conn !== s || ms.error !== (err ?? null) || ms.info !== client.info;
        ms.conn = s; ms.error = err ?? null; ms.info = client.info;
        // A cached seq only means something to the daemon it was read from.
        if (s !== "connected") this.viewCache.dropMachine(ms.key);
        // A restarting daemon cannot report its own success — it is gone by
        // then. Reconnecting is the success, so say so here.
        if (s === "connected") void this.drainPending(ms.key);
        if (s === "connected") this.sendWaiting(ms.key);
        // The machine needs the list as this client knows it now, and it may
        // have changed while it was away.
        // A token rotated on the machine is learned first (#319), so the
        // list does not hand every machine the old one again.
        if (s === "connected") { void this.learnToken(ms.key).then(() => this.syncPeers(ms.key)); this.settleFleet(ms); }
        // A `!` command outlives the socket; its screen comes back with it (#253).
        if (s === "connected") this.reattachRun(ms.key);
        if (s === "connected" && ms.restarting) {
          ms.restarting = false;
          const at = ms.update?.state === "restarting" ? ms.update.toCommit : null;
          if (ms.update?.state === "restarting") ms.update = { ...ms.update, state: "succeeded", finishedAt: new Date().toISOString() };
          this.notify(`${ms.info?.name ?? ms.saved.name} is back up${at ? ` on ${at}` : ""}`, "success");
        }
        if (changed) this.touchFromMachine();
        this.followCopies(ms, s);
      },
      shellSnapshot: (snap) => {
        ms.info = snap.machine;
        ms.projects = new Map(snap.projects.map((p) => [p.id, p]));
        this.adoptFolds(ms.key, snap.projects);
        ms.threads = new Map(snap.threads.map((t) => [t.id, t]));
        ms.runs = new Map((snap.runs ?? []).map((r) => [r.id, r]));
        if (saved.machineId !== snap.machine.machineId) { saved.machineId = snap.machine.machineId; this.persist(); }
        this.settleFleet(ms);
        this.maybeFirstRun(ms.key, snap.projects);
        this.touchFromMachine();
      },
      shellEvent: (ev) => this.applyShell(ms, ev),
      shellSynchronized: () => this.touchFromMachine(),
      threadEvent: (threadId, ev) => this.applyThread(saved.url, threadId, ev),
      threadSynchronized: () => this.touchFromMachine(),
      terminalEvent: (terminalId, ev) => this.applyTerminal(terminalId, ev),
      machineUpdate: (update) => {
        const prev = ms.update;
        ms.update = update;
        // The drop that follows is the update working, so the client has to be
        // told before it happens — otherwise it gives up on the daemon it was
        // asked to restart, and the reconnect that reports success never comes.
        if (update.state === "restarting") { ms.restarting = true; client.expectRestart(); }
        this.noticeUpdate(ms, prev, update);
        this.touchFromMachine();
      },
      machinePanels: (panels) => { ms.panels = panels; this.touchFromMachine(); },
      machineClaudeInstall: (run) => {
        ms.claudeInstall = run;
        const who = ms.info?.name ?? ms.key;
        if (run.state === "failed") this.notify(`${who}: ${run.error ?? "claude update failed"}`, "error");
        else if (run.state === "succeeded") this.notify(`${who}: Claude Code ${run.version ?? "updated"} from the next session on`, "success");
        this.touchFromMachine();
      },
    }, this.clientOpts);
    this.clients.set(saved.url, client);
    client.start();
    if (persist) { this.config.machines.push(saved); this.persist(); void this.syncPeerLists(); }
    this.touch();
  }

  removeMachine(key: string) {
    this.clients.get(key)?.stop();
    this.clients.delete(key);
    this.state.machines.delete(key);
    this.state.order = this.state.order.filter((k) => k !== key);
    this.config.machines = this.config.machines.filter((m) => m.url !== key);
    // A clone owed by a machine that is gone is owed by nobody.
    this.config.prefs.pendingProjects = this.pending.filter((p) => p.machine !== key);
    this.persist();
    if (this.state.selected?.machine === key) this.select(null);
    this.viewCache.dropMachine(key);
    this.touch();
    void this.syncPeerLists();
  }

  // ---- the conversations of a machine that is away ---------------------------

  /** Read the copies again when a machine goes or comes, and put a view that came from a copy back on its own machine. */
  private followCopies(ms: MachineState, conn: ConnState): void {
    if (conn !== "connected") {
      if (!this.isAway(ms.key)) return;
      void this.readCopy(ms);
      // It held the copy of another machine that is away: a third machine may hold one too.
      for (const other of this.state.machines.values()) if (other.copy?.key === ms.key) { delete other.copy; void this.readCopy(other); }
      return;
    }
    delete ms.copy;
    const v = this.state.view;
    if (v?.machine === ms.key && (v.fromCopy || v.error)) void this.select({ machine: v.machine, threadId: v.threadId });
    // This machine may hold the copy that one of the others lacks.
    for (const other of this.state.machines.values()) if (!other.copy && this.isAway(other.key)) void this.readCopy(other);
  }

  private isAway(machine: string): boolean {
    const client = this.clients.get(machine);
    return !!client && machineIsAway(client.state, client.attempts);
  }

  private readingCopy = new Set<string>();
  /** Find a copy of a machine that is away, and paint its rows where the machine's own would be. */
  private async readCopy(ms: MachineState): Promise<void> {
    const machineId = ms.info?.machineId ?? ms.saved.machineId;
    if (!machineId || ms.copy || this.readingCopy.has(ms.key)) return;
    const holders = this.state.order.flatMap((key) => {
      const c = this.clients.get(key);
      return key !== ms.key && c?.state === "connected" ? [{ key, local: isLoopbackUrl(key), rpc: c.rpc.bind(c) }] : [];
    });
    if (holders.length === 0) return;
    this.readingCopy.add(ms.key);
    const found = await findCopy(holders, machineId).finally(() => this.readingCopy.delete(ms.key));
    if (!found || this.clients.get(ms.key)?.state === "connected") return;
    ms.copy = found.held;
    foldCopy(ms, found.shell);
    this.touchFromMachine();
    const v = this.state.view;
    if (v?.machine !== ms.key) return;
    if (v.error || (v.loading && v.items.size === 0)) await this.select({ machine: v.machine, threadId: v.threadId });
    if (this.state.outbox.of(v.machine, v.threadId).some((m) => m.state === "waiting")) {
      this.notify(`${waitingLine(machineLabel(this.state, ms.key), machineLabel(this.state, ms.copy.key))}: ctrl+k`, "warning");
    }
  }

  /** The machine the open conversation can go on on, or null while its own machine answers. */
  continueOn(): string | null {
    const v = this.state.view;
    const copy = v && this.state.machines.get(v.machine)?.copy;
    return copy && this.clients.get(copy.key)?.state === "connected" ? copy.key : null;
  }

  /** Go on with the open conversation on the machine that holds its copy. The reader said yes. */
  async continueHere(): Promise<void> {
    const v = this.state.view;
    const ms = v && this.state.machines.get(v.machine);
    const client = ms?.copy && this.clients.get(ms.copy.key);
    if (!v || !ms?.copy || !client) return;
    const { key, machineId } = ms.copy;
    const here = machineLabel(this.state, key);
    try {
      this.notify(`continuing on ${here}…`);
      const { threadId } = await client.rpc("copy.continue", { machineId, threadId: v.threadId }, CONTINUE_WAIT_MS);
      const old = ms.threads.get(v.threadId);
      const project = old && ms.projects.get(old.projectId);
      const holder = this.state.machines.get(key)?.info?.machineId ?? "";
      if (old) ms.threads.set(old.id, { ...old, movedTo: { machineId: holder, threadId } });
      if (project && isChatProject(project)) ms.projects.set(project.id, { ...project, movedTo: { machineId: holder } });
      const draft = this.draft(v.threadId);
      if (draft) { this.setDraft(threadId, draft); this.setDraft(v.threadId, ""); }
      const messages = this.state.outbox.rehome({ machine: v.machine, threadId: v.threadId }, { machine: key, threadId }, randomUUID);
      await this.select({ machine: key, threadId });
      this.notify(continuedLine(here), "success");
      // One after another, so that they arrive in the order they were written.
      for (const m of messages) await this.deliver(m);
    } catch (e) { this.notify(`could not continue on ${here}: ${e instanceof Error ? e.message : String(e)}`, "error"); }
  }

  /** One page of a conversation from a copy. */
  private copyPage(copy: HeldCopy, threadId: string, limit: number, beforeSeq?: number): Promise<ThreadSnapshot> {
    const client = this.clients.get(copy.key);
    if (!client) return Promise.reject(new Error("not connected"));
    return client.rpc("copy.thread", { machineId: copy.machineId, threadId, limit, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
  }

  client(key: string): MachineClient | undefined { return this.clients.get(key); }

  /**
   * Dial a machine the client has given up on, and give it a fresh budget.
   *
   * This is the whole answer to "a machine that comes back on its own": there
   * is no heartbeat. A probe slow enough to be cheap is also slow enough that
   * the reader who wants the machine now presses this instead, and a state that
   * keeps probing in the background is not the honest "we have stopped trying"
   * that the offline row promises. One key, and the count starts again.
   */
  retryMachine(key: string) {
    const ms = this.state.machines.get(key);
    const client = this.clients.get(key);
    if (!ms || !client) return;
    const who = ms.info?.name ?? ms.saved.name;
    if (ms.conn === "connected") { this.notify(`${who} is already connected`); return; }
    // A dial in flight is left alone by `retry`, so do not promise a new one.
    if (ms.conn === "connecting") { this.notify(`${who}: already trying…`); return; }
    client.retry();
    this.notify(`${who}: trying again…`);
  }

  private applyShell(ms: MachineState, ev: ShellEvent) {
    switch (ev.kind) {
      case "machine.updated": ms.info = ev.machine; this.settleFleet(ms); break;
      case "project.upserted": ms.projects.set(ev.project.id, ev.project); break;
      case "project.removed": ms.projects.delete(ev.projectId); break;
      case "thread.upserted": {
        const prev = ms.threads.get(ev.thread.id);
        ms.threads.set(ev.thread.id, ev.thread);
        const v = this.state.view;
        if (v && v.machine === ms.key && v.threadId === ev.thread.id) v.thread = ev.thread;
        else if (prev) this.noticeTransition(ms, prev, ev.thread);
        this.noticeRunProgress(ms, ev.thread);
        break;
      }
      case "thread.removed": ms.threads.delete(ev.threadId); break;
      // A run arrives whole, the way a timeline item does, so there is no
      // partial state to reconcile after a reconnect.
      case "run.upserted": ms.runs.set(ev.run.id, ev.run); break;
      case "run.removed": ms.runs.delete(ev.runId); break;
    }
    this.touchFromMachine();
  }

  /**
   * Bell + notice when a background thread needs you or finishes.
   *
   * What counts as news is `threadNews` in `@covey/client`, which the phone
   * reads as well — a thread this client calls done and the phone says nothing
   * about is one reader with two answers. What is left here is what a terminal
   * does with the answer: the mark on the row, the bell, and the one line.
   */
  private noticeTransition(ms: MachineState, prev: Thread, next: Thread) {
    const news = threadNews(prev, next);
    if (!news) return;
    const who = `${cutTo(next.title, 40)} @${ms.info?.name ?? ms.saved.name}`;
    // News that marks nothing is news the reader cannot act on — a turn that
    // ended into a review. It gets the line and not the bell, because silence
    // would read as a thread that stalled.
    if (!news.mark) { this.notify(`${news.lead}: ${who}`); return; }
    this.state.attention.set(`${ms.key}:${next.id}`, news.mark);
    if (!this.config.prefs.quiet) process.stdout.write("\x07");
    this.notify(`${news.lead}: ${who}`, news.mark === "error" ? "error" : news.mark === "done" ? "success" : "info");
  }

  /** A running update is worth a line even when its panel is closed. */
  private noticeUpdate(ms: MachineState, prev: MachineUpdate | null, next: MachineUpdate) {
    const who = ms.info?.name ?? ms.saved.name;
    if (next.state === "failed" && prev?.state !== "failed") { this.notify(`update failed on ${who}: ${next.error ?? "see the panel"}`, "error"); return; }
    if (next.state === "succeeded" && prev?.state !== "succeeded") { this.notify(`${who} updated${next.toCommit ? ` to ${next.toCommit}` : ""}`, "success"); return; }
    // "restarting" is the last thing a daemon can say about itself; the
    // matching "back up" notice comes from the reconnect.
    if (next.state === "restarting" && prev?.state !== "restarting") { this.notify(`${who}: restarting the daemon…`); return; }
    const running = next.steps.find((s) => s.status === "running");
    const before = prev?.steps.find((s) => s.status === "running");
    if (running && running.name !== before?.name) this.notify(`${who}: ${running.label}…`);
  }

  private applyThread(machine: string, threadId: string, ev: ThreadEvent) {
    const v = this.state.view;
    if (process.env.COVEY_EVLOG) { try { appendFileSync(process.env.COVEY_EVLOG, JSON.stringify({ t: Date.now(), ev: ev.kind, seq: ev.seq, item: (ev as any).item?.kind, viewThread: v?.threadId?.slice(0, 8), evThread: threadId.slice(0, 8), items: v?.items.size, loading: v?.loading }) + "\n"); } catch { /* ignore */ } }
    if (!v || v.machine !== machine || v.threadId !== threadId) return;
    switch (ev.kind) {
      case "item.upserted":
        v.items.set(ev.item.id, ev.item);
        if (ev.item.kind === "shell") this.adoptRun();
        // The daemon's own item takes the place of the local message.
        if (ev.item.kind === "user") this.state.outbox.settle(machine, threadId, (id) => v.items.has(id));
        break;
      case "item.removed": v.items.delete(ev.itemId); break;
      case "thread.updated": v.thread = ev.thread; break;
      // `/clear` (#16): the whole transcript at once, and there is no older
      // page behind an empty one.
      case "thread.cleared": v.items.clear(); v.hasMore = false; this.state.outbox.cleared(machine, threadId); break;
      // The SDK replaces its command list rather than patching it, so we do too.
      case "commands.updated": v.commands = ev.commands; break;
    }
    // A resent snapshot carries each item's own seq, which is older than the
    // subscription's, so take the highest and never go backwards.
    v.seq = Math.max(v.seq, ev.seq);
    // A count of lines from the bottom means nothing against no lines, so the
    // cleared thread follows the bottom again rather than hold a scroll into
    // a transcript that has gone.
    this.setFromMachine(ev.kind === "thread.cleared"
      ? { view: { ...v }, scrollFromBottom: 0, scrollAnchor: null }
      : { view: { ...v } });
  }

  // ---- selection -----------------------------------------------------------

  private selectGen = 0;

  /**
   * Keep the view the reader leaves, so that coming back needs no snapshot.
   * A half-loaded or failed view is not kept: its items are a fragment and its
   * seq says nothing about where they came from.
   */
  private cacheCurrentView() {
    const v = this.state.view;
    if (!v || v.loading || v.error || v.seq === 0 || v.fromCopy) return;
    this.viewCache.put(v.machine, v.threadId, { thread: v.thread, items: v.items, hasMore: v.hasMore, seq: v.seq, commands: v.commands });
  }

  /**
   * Open a thread. `limit` is how many of the newest items to fetch: a preview
   * asks for about a screen's worth, because that is all it can paint, and the
   * rest arrives through loadOlder() when the reader scrolls back or opens the
   * thread for real. The cost is not the bytes so much as the layout — every
   * loaded item is rendered to lines on every frame, whether or not it is on
   * screen — so a page that fits the pane is several times cheaper per row.
   */
  async select(sel: { machine: string; threadId: string } | null, limit = FULL_PAGE) {
    const gen = ++this.selectGen;
    const prev = this.state.selected;
    this.cacheCurrentView();
    // The panel belongs to the thread it was opened on, so a move to another
    // one lets go of it. The *shell* keeps running on the daemon with its
    // directory and its output, and ctrl+` on that thread again attaches to it
    // and paints what it wrote — so the only thing lost here is the list the
    // ↑ key walks, which is a client's note and not the shell's.
    const dropTerminal = this.state.terminal && this.state.terminal.threadId !== sel?.threadId ? { terminal: null } : {};
    // Not awaited: releasing the old machine's subscription is bookkeeping, and
    // the new thread's snapshot does not wait on it.
    if (prev && prev.machine !== sel?.machine) void this.clients.get(prev.machine)?.unwatchThread();
    if (!sel) { this.set({ selected: null, view: null, ...dropTerminal }); return; }
    const client = this.clients.get(sel.machine);
    const ms = this.state.machines.get(sel.machine);
    this.state.attention.delete(`${sel.machine}:${sel.threadId}`);
    this.config.prefs.lastSelected = sel; this.persist();

    const cached = this.viewCache.take(sel.machine, sel.threadId);
    if (cached) {
      // Paint first, reconcile after. The subscription replays every event
      // after the seq these items were cached at, so nothing here is trusted;
      // it is only early. `limit` does not apply — the reader gets the page
      // they had, and App tops it up through loadOlder() if it is short of the
      // pane.
      const view: ThreadView = {
        machine: sel.machine, threadId: sel.threadId, thread: ms?.threads.get(sel.threadId) ?? cached.thread,
        items: cached.items, loading: false, error: null, hasMore: cached.hasMore, loadingOlder: false, seq: cached.seq,
        // The menu comes back with the items; the directories are read again,
        // because a file may have appeared since the reader was last here.
        commands: cached.commands, dirs: new Map(),
      };
      this.set({ selected: sel, view, scrollFromBottom: 0, scrollAnchor: null, diffView: null, ...dropTerminal });
      client?.resumeThread(sel.threadId, cached.seq);
      this.adoptRun();
      return;
    }

    const view: ThreadView = { machine: sel.machine, threadId: sel.threadId, thread: ms?.threads.get(sel.threadId) ?? null, items: new Map(), loading: true, error: null, hasMore: false, loadingOlder: false, seq: 0, commands: null, dirs: new Map() };
    this.set({ selected: sel, view, scrollFromBottom: 0, scrollAnchor: null, diffView: null, ...dropTerminal });
    try {
      const copy = client?.state === "connected" ? undefined : ms?.copy;
      const snap: ThreadSnapshot | undefined = copy ? await this.copyPage(copy, sel.threadId, limit) : await client?.watchThread(sel.threadId, limit);
      if (gen !== this.selectGen || this.state.selected?.threadId !== sel.threadId) return;
      if (process.env.COVEY_EVLOG) { try { appendFileSync(process.env.COVEY_EVLOG, JSON.stringify({ t: Date.now(), snapshot: sel.threadId.slice(0, 8), seq: snap?.seq, items: snap?.items.length, liveItems: view.items.size }) + "\n"); } catch { /* ignore */ } }
      if (snap) {
        view.thread = snap.thread;
        // Merge rather than replace: live events may already have landed in
        // view.items while the snapshot was in flight. Upserts are idempotent.
        const merged = new Map(snap.items.map((i) => [i.id, i]));
        for (const [id, it] of view.items) if (!merged.has(id) || (merged.get(id)!.updatedAt < it.updatedAt)) merged.set(id, it);
        view.items = merged;
        view.hasMore = snap.hasMore;
        view.commands = snap.commands;
        if (copy) view.fromCopy = true;
        // Events that landed while the snapshot was in flight already carried
        // the view past the snapshot's seq, so keep the higher of the two.
        view.seq = Math.max(view.seq, snap.seq);
      }
      view.loading = false;
      this.set({ view: { ...view } });
      this.adoptRun();
    } catch (e: any) {
      view.loading = false; view.error = e.message;
      this.set({ view: { ...view } });
    }
  }

  // ---- ui ------------------------------------------------------------------

  setFocus(f: Focus) { this.set({ focus: f }); }
  toggleSidebar() { this.set({ sidebarCollapsed: !this.state.sidebarCollapsed }); this.config.prefs.sidebarCollapsed = this.state.sidebarCollapsed; this.persist(); }
  toggleHidden() { this.set({ showHidden: !this.state.showHidden }); this.config.prefs.showHidden = this.state.showHidden; this.persist(); }
  setOverlay(o: Overlay | null) { this.set({ overlay: o }); }
  // `defaultOpen` is what the row shows before the user has ever touched it:
  // projects start open, the archived folder starts furled.
  toggleExpanded(key: string, defaultOpen = true) { this.state.expanded[key] = !(this.state.expanded[key] ?? defaultOpen); this.config.prefs.expanded = this.state.expanded; this.persist(); this.touch(); }
  isExpanded(key: string, defaultOpen = true) { return this.state.expanded[key] ?? defaultOpen; }
  /** Open a folded row, or shut an open one. Either way, the reader has now
   *  said something about this row that the level of detail does not. */
  toggleItem(id: string) { const s = new Set(this.state.toggledRows); s.has(id) ? s.delete(id) : s.add(id); this.set({ toggledRows: s }); }
  /**
   * Move to the next level of detail, which is what ctrl+o does (#149).
   *
   * Sticky across restarts: how much machinery you read a transcript with is a
   * preference, not a per-thread decision. The rows the reader opened by hand
   * go with it — they were answers to the old level, and at the new one half
   * of them would mean the opposite of what the reader meant.
   */
  cycleLod(step = 1) {
    const at = LOD_ORDER.indexOf(this.state.lod);
    const next = LOD_ORDER[(at + step + LOD_ORDER.length) % LOD_ORDER.length]!;
    this.setLod(next);
  }

  /** Read transcripts at `lod` from now on. */
  setLod(lod: Lod) {
    this.set({ lod, toggledRows: new Set() });
    this.config.prefs.lod = lod;
    this.persist();
    this.notify(`${LOD_LABEL[lod].label.toLowerCase()} — ${LOD_LABEL[lod].hint}`);
  }

  /** Which palette the client paints in. */
  get theme(): string { return themeId(); }

  /**
   * Paint in `id` from now on.
   *
   * The palette is this device's, like the level of detail: no command carries
   * it and no daemon hears about it. `setTheme` rewrites the one object every
   * pane reads, so the repaint here is all that is left to do.
   */
  setTheme(id: string) {
    if (!setTheme(id)) { this.notify(`no theme called ${id}`, "error"); return; }
    this.config.prefs.theme = id;
    this.persist();
    this.set({});
    const t = themeFor(id);
    this.notify(`${t.label} — ${t.hint}`);
  }

  /**
   * Whether a thread the reader is not reading rings the terminal bell.
   *
   * Stored the other way round (`prefs.quiet`), because that is the name it
   * was written under and a rollback must still find it.
   */
  get bell(): boolean { return !this.config.prefs.quiet; }

  setBell(on: boolean) {
    this.config.prefs.quiet = !on;
    this.persist();
    this.set({});
    this.notify(on ? "the bell rings when a thread needs approval, finishes or fails" : "the bell is off");
  }

  /** The next theme in the list, which is what a key that cycles them wants. */
  cycleTheme(step = 1) {
    const at = THEMES.findIndex((t) => t.id === themeId());
    this.setTheme(THEMES[(at + step + THEMES.length) % THEMES.length]!.id);
  }

  /** `anchor` is the line under the top row at `n`; App measures it against the layout it drew. */
  setScroll(n: number, anchor: ScrollAnchor | null = null) { this.set({ scrollFromBottom: Math.max(0, n), scrollAnchor: n > 0 ? anchor : null }); }
  setDraft(threadId: string, text: string) { this.state.drafts.set(threadId, text); }
  draft(threadId: string) { return this.state.drafts.get(threadId) ?? ""; }

  attachments(threadId: string) { return this.state.pendingAttachments.get(threadId) ?? []; }
  setAttachments(threadId: string, atts: TaggedAttachment[]) {
    if (atts.length === 0) this.state.pendingAttachments.delete(threadId);
    else this.state.pendingAttachments.set(threadId, atts);
    this.touch();
  }
  /**
   * Drop the attachments whose tag the user deleted from the draft. The tag is
   * the only record of the file in the text, so no tag means no attachment.
   */
  syncAttachments(threadId: string, text: string) {
    const cur = this.attachments(threadId);
    if (cur.length === 0) return cur;
    const kept = keepTagged(text, cur);
    if (kept.length === cur.length) return cur;
    if (kept.length === 0) this.state.pendingAttachments.delete(threadId);
    else this.state.pendingAttachments.set(threadId, kept);
    this.touch();
    return kept;
  }
  clearAttachments(threadId: string) {
    if (this.state.pendingAttachments.delete(threadId)) this.touch();
  }

  pastes(threadId: string) { return this.state.pendingPastes.get(threadId) ?? []; }
  setPastes(threadId: string, held: PastedText[]) {
    if (held.length === 0) this.state.pendingPastes.delete(threadId);
    else this.state.pendingPastes.set(threadId, held);
    this.touch();
  }
  /**
   * Drop the text whose chip the reader deleted from the draft. The chip is the
   * only record of a paste, as a tag is the only record of a file.
   */
  syncPastes(threadId: string, text: string) {
    const cur = this.pastes(threadId);
    if (cur.length === 0) return cur;
    const kept = keepTagged(text, cur);
    if (kept.length === cur.length) return cur;
    if (kept.length === 0) this.state.pendingPastes.delete(threadId);
    else this.state.pendingPastes.set(threadId, kept);
    this.touch();
    return kept;
  }
  clearPastes(threadId: string) {
    if (this.state.pendingPastes.delete(threadId)) this.touch();
  }

  // ---- selection -----------------------------------------------------------

  beginSelection(pane: Selection["pane"], line: number, col: number) {
    this.set({ selection: { pane, anchor: { line, col }, head: { line, col }, dragging: true } });
  }
  /** Put a finished selection down in one go, the way a double or triple click
   *  makes one. `dragging` is false, so pointer motion after it leaves it
   *  alone: the user asked for a word, not for the start of a drag. */
  setSelection(pane: Selection["pane"], anchor: Selection["anchor"], head: Selection["head"]) {
    this.set({ selection: { pane, anchor, head, dragging: false } });
  }
  extendSelection(line: number, col: number) {
    const s = this.state.selection;
    if (!s || !s.dragging) return;
    this.set({ selection: { ...s, head: { line, col } } });
  }
  /** Finish a drag. Returns false if it was really just a click. */
  endSelection(): boolean {
    const s = this.state.selection;
    if (!s) return false;
    if (selectionIsEmpty(s)) { this.set({ selection: null }); return false; }
    this.set({ selection: { ...s, dragging: false } });
    return true;
  }
  clearSelection() {
    if (this.state.selection) this.set({ selection: null });
  }

  /**
   * A line at the foot of the screen.
   *
   * Frame-paced, even though a reader's own action raises some of these. Most
   * of them come from a machine — `noticeTransition` fires when any of eight
   * agents wants an approval or finishes, `noticeUpdate` on every step of an
   * update — and those arrive one websocket frame at a time, so an immediate
   * paint each would be eight full renders back to back at exactly the moment
   * the budget exists to protect. A notice a reader's own keypress raised rides
   * out on that keypress's own paint, or lands within a frame; either way it is
   * under the threshold at which anybody could tell.
   */
  notify(text: string, tone: Notice["tone"] = "info") {
    this.setFromMachine({ notice: { text, tone, at: Date.now() } });
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    // A warning says what covey did instead of what was asked, so it wants
    // the same reading time a failure gets.
    this.noticeTimer = setTimeout(() => this.setFromMachine({ notice: null }), tone === "error" || tone === "warning" ? 8000 : 4000);
  }

  private persist() { try { saveConfig(this.config); } catch { /* ignore */ } }

  /** Undefined until the user picks one, so new threads inherit the mode from
   *  the user's own Claude settings instead of covey forcing "default". */
  get defaultPermissionMode(): PermissionMode | undefined { return this.config.prefs.defaultPermissionMode; }

  /**
   * Change a thread's permission mode and remember it as the default for new
   * threads — otherwise you end up re-selecting bypass on every new thread.
   * If an approval is already waiting, a switch to a mode that would not have
   * asked resolves it, so you are not stuck on a prompt you just opted out of.
   */
  async setPermissionMode(threadId: string, mode: PermissionMode) {
    await this.threadCommand({ type: "thread.setPermissionMode", threadId, mode });
    this.config.prefs.defaultPermissionMode = mode;
    this.persist();
    if (mode === "bypassPermissions" || mode === "acceptEdits") {
      const p = this.pendingRequest();
      if (p?.kind === "approval") await this.respondApproval("allow");
    }
    this.notify(
      mode === "bypassPermissions" ? "bypass permissions — tools now run without asking" : `permission mode: ${mode}`,
      mode === "bypassPermissions" ? "error" : "info",
    );
  }

  /**
   * Turn incremental text on or off for one thread. The daemon applies it to
   * the live session at once, so a turn already in flight changes with it.
   */
  async setStreaming(threadId: string, streaming: boolean) {
    await this.threadCommand({ type: "thread.setStreaming", threadId, streaming });
    this.notify(streaming ? "streaming on — text arrives token by token" : "streaming off — each reply lands whole");
  }

  // ---- actions -------------------------------------------------------------

  /**
   * Clone a repository on a machine and record it as a project there. A
   * machine that is not connected gets the request later: it goes on the
   * pending list in the client's config, and `drainPending` sends it when
   * the machine next answers. That is what lets an offline machine join a
   * pool now.
   */
  async createProject(machine: string, url: string, title?: string, baseBranch?: string): Promise<void> {
    const name = machineLabel(this.state, machine);
    const extra = { ...(title ? { title } : {}), ...(baseBranch ? { baseBranch } : {}) };
    if (this.state.machines.get(machine)?.conn !== "connected") {
      // Keyed by the base as well as the URL: one repository on two branches
      // is two projects, so a machine can owe two clones of one URL.
      if (!this.pending.some((p) => p.machine === machine && p.url === url && (p.baseBranch ?? null) === (baseBranch ?? null))) {
        this.pending.push({ machine, url, ...extra });
        this.persist();
      }
      this.notify(`${name} is not connected; it clones ${url} when it next answers`);
      return;
    }
    this.notify(`clone of ${url} started on ${name}…`);
    const err = await this.threadCommand({ type: "project.create", url, ...extra }, machine, CLONE_WAIT_MS);
    if (err === null) this.notify(`project added on ${name}${baseBranch ? `, working from ${baseBranch}` : ""}`, "success");
  }

  /** Clone a repository on every machine given: the pool of a new project. */
  async createProjectOn(machines: string[], url: string, title?: string, baseBranch?: string): Promise<void> {
    await Promise.all(machines.map((mk) => this.createProject(mk, url, title, baseBranch)));
  }

  /**
   * Make a local project on one machine: a directory, and no repository. The
   * name is the project's identity, so the same name on two machines is one
   * row in the sidebar; `title` is what the reader sees.
   *
   * A machine that is away owes it, as it owes a clone. There is nothing to
   * fetch, so this is quick and the ordinary command timeout is enough.
   */
  async createLocalProject(machine: string, local: string, title?: string): Promise<void> {
    const name = machineLabel(this.state, machine);
    const extra = title ? { title } : {};
    if (this.state.machines.get(machine)?.conn !== "connected") {
      if (!this.pending.some((p) => p.machine === machine && p.local === local)) {
        this.pending.push({ machine, local, ...extra });
        this.persist();
      }
      this.notify(`${name} is not connected; it makes ${title ?? local} when it next answers`);
      return;
    }
    const err = await this.threadCommand({ type: "project.create", local, ...extra }, machine);
    if (err === null) this.notify(`${title ?? local} added on ${name}`, "success");
  }

  /** Make a local project on every machine given: the pool of a new project. */
  async createLocalProjectOn(machines: string[], local: string, title?: string): Promise<void> {
    await Promise.all(machines.map((mk) => this.createLocalProject(mk, local, title)));
  }

  /**
   * Turn a local project into a repository project, on every machine of its
   * pool, so the loop applies to it.
   *
   * `pusher` is the machine whose directory becomes the repository's first
   * commit. It goes first and alone: the rest of the pool needs the branch it
   * pushes, so a machine asked before the push would be refused for a
   * repository with no commits. A machine that fails leaves its own row a
   * local project and says so, and the pool then reads as it is — some
   * machines on the repository and some not — which the reader fixes by
   * pressing the key again.
   */
  async makeProjectGit(pool: { machine: string; projectId: string }[], pusher: string, url: string): Promise<void> {
    const first = pool.find((x) => x.machine === pusher);
    if (!first) { this.notify("that machine does not hold this project", "error"); return; }
    this.notify(`${machineLabel(this.state, pusher)} pushes the project to ${url}…`);
    const err = await this.threadCommand({ type: "project.makeGit", projectId: first.projectId, url }, pusher, CLONE_WAIT_MS);
    if (err !== null) return;
    this.notify(`${url} now holds the project`, "success");
    const rest = pool.filter((x) => x.machine !== pusher);
    if (rest.length === 0) return;
    await Promise.all(rest.map(async (x) => {
      const e = await this.threadCommand({ type: "project.makeGit", projectId: x.projectId, url, push: false }, x.machine, CLONE_WAIT_MS);
      if (e === null) this.notify(`${machineLabel(this.state, x.machine)} cloned it`, "success");
    }));
  }

  /**
   * What machines that were away still owe: clones they were asked for. The
   * list lives in the config, and nowhere else, so what `pendingFor` reports
   * and what `persist` writes are one thing.
   */
  private get pending(): { machine: string; url?: string; local?: string; title?: string; baseBranch?: string }[] {
    return this.config.prefs.pendingProjects ??= [];
  }

  /**
   * Send a machine the clones it was asked for while it was away, all at
   * once: the daemon runs clones of different repositories side by side. An
   * entry leaves the list when the machine has the project, and not before,
   * so a client that stops mid-clone still owes it on the next start.
   */
  private async drainPending(machine: string): Promise<void> {
    const mine = this.pending.filter((p) => p.machine === machine);
    const client = this.clients.get(machine);
    if (mine.length === 0 || !client) return;
    const name = machineLabel(this.state, machine);
    const done = new Set<typeof mine[number]>();
    await Promise.all(mine.map(async (p) => {
      const what = p.local ? (p.title ?? p.local) : p.url!;
      try {
        const extra = { ...(p.title ? { title: p.title } : {}) };
        if (p.local) await client.command({ type: "project.create", local: p.local, ...extra });
        else await client.command({ type: "project.create", url: p.url!, ...extra, ...(p.baseBranch ? { baseBranch: p.baseBranch } : {}) }, CLONE_WAIT_MS);
        this.notify(p.local ? `${name} made ${what}` : `${name} cloned ${what}`, "success");
        done.add(p);
      } catch (e: any) {
        // A project that is already there is the request done. Anything
        // else stays on the list, and the next connection tries again.
        if (e?.code === "exists") { done.add(p); return; }
        this.notify(`${name} could not add ${what}: ${e?.message ?? e}`, "error");
      }
    }));
    if (done.size === 0) return;
    this.config.prefs.pendingProjects = this.pending.filter((p) => !done.has(p));
    this.persist();
  }

  /** The machines a repository is still to be cloned on for a base, by machine key. */
  pendingFor(url: string, baseBranch?: string): string[] {
    return this.pending.filter((p) => p.url === url && (p.baseBranch ?? null) === (baseBranch ?? null)).map((p) => p.machine);
  }

  /** The machines a local project is still to be made on, by machine key. */
  pendingLocalFor(local: string): string[] {
    return this.pending.filter((p) => p.local === local).map((p) => p.machine);
  }

  /**
   * Rename a project on every machine of its pool. Each daemon holds its own
   * row, so the name goes to each; the sidebar reads the first machine's,
   * and after this they agree.
   */
  async renameProject(pool: { machine: string; projectId: string }[], title: string): Promise<void> {
    await Promise.all(pool.map((x) => this.threadCommand({ type: "project.update", projectId: x.projectId, title }, x.machine)));
  }

  /**
   * Change the branch a project works from, on every machine of its pool.
   * `null` returns it to the remote's default branch. The threads that exist
   * keep their worktrees; the next thread starts from the new base and the
   * next pull request targets it.
   */
  async setProjectBase(pool: { machine: string; projectId: string }[], baseBranch: string | null): Promise<void> {
    const errors = await Promise.all(pool.map((x) => this.threadCommand({ type: "project.update", projectId: x.projectId, baseBranch }, x.machine)));
    if (errors.every((e) => e === null)) this.notify(baseBranch ? `new threads start from ${baseBranch}, and pull requests target it` : "new threads start from the remote's default branch", "success");
  }

  /**
   * "No checks counts as ready" for a project, on every machine of its pool.
   * Off is the default: a change nothing tested never merges by itself.
   */
  async setNoChecksReady(pool: { machine: string; projectId: string }[], on: boolean): Promise<void> {
    const errors = await Promise.all(pool.map((x) => this.threadCommand({ type: "project.update", projectId: x.projectId, noChecksReady: on }, x.machine)));
    if (errors.every((e) => e === null)) this.notify(on ? "a change with no checks now counts as ready to merge" : "a change with no checks no longer counts as ready", "success");
  }

  /**
   * Move the folds a project had under its old key, `<machine>:<project id>`,
   * to the group key it has now, its pool key. A fold the reader made before
   * projects were pooled would otherwise open without a word, and the old key
   * would sit in the config for ever.
   */
  private adoptFolds(machine: string, projects: Project[]): void {
    let moved = false;
    for (const p of projects) {
      const pool = projectPool(p);
      if (!pool) continue;
      for (const [from, to] of [[`${machine}:${p.id}`, pool], [`${machine}:${p.id}:archived`, archiveKey(pool)]] as const) {
        if (!(from in this.state.expanded)) continue;
        if (!(to in this.state.expanded)) this.state.expanded[to] = this.state.expanded[from]!;
        delete this.state.expanded[from];
        moved = true;
      }
    }
    if (moved) { this.config.prefs.expanded = this.state.expanded; this.persist(); }
  }

  /**
   * Set or remove secrets, on every machine the panel names (#126).
   *
   * The values leave this process for one destination, the daemon that runs
   * the work; nothing here keeps a copy, and the panel reads names alone
   * afterwards.
   */
  async setSecrets(scope: SecretScope, targets: SecretTarget[], writes: SecretWrite[]): Promise<boolean> {
    const errors = await Promise.all(targets.map((t) => this.threadCommand(
      scope === "project"
        ? { type: "project.setSecrets", projectId: t.ownerId, secrets: writes }
        : { type: "thread.setSecrets", threadId: t.ownerId, secrets: writes },
      t.machine,
    )));
    return errors.every((e) => e === null);
  }

  /**
   * Put a project away, or bring it back, on every machine of its pool.
   *
   * The whole pool, because the row is the pool: a project archived on one
   * machine and not on another is one project with two answers, and the
   * sidebar paints it live until the last machine agrees.
   *
   * Which is why a machine that did not answer is *named*, with what the row
   * does meanwhile. `threadCommand` has already said `not connected` by the
   * time this runs, and that sentence names no machine and no project: a
   * reader who pressed `x` on a two-machine pool with one machine asleep would
   * otherwise be handed those two words beside a row that did not move, with
   * nothing to tie them together. This is the one case the rule above it
   * exists for, so it is worth a sentence of its own.
   */
  async archiveProject(pool: { machine: string; projectId: string }[], archived: boolean): Promise<void> {
    const errors = await Promise.all(pool.map(async (x) => [x.machine, await this.threadCommand({ type: "project.archive", projectId: x.projectId, archived }, x.machine)] as const));
    const away = [...new Set(errors.filter(([, e]) => e !== null).map(([m]) => machineLabel(this.state, m)))];
    if (away.length === 0) {
      this.notify(archived ? "archived — press x on it under ARCHIVED to bring it back" : "back in the project list", "success");
      return;
    }
    const who = `${away.join(", ")} did not answer`;
    // Which way the row went is not the same question as which way the write
    // went: archived is `every`, so one refusal keeps the project in the list,
    // while one machine that *did* unarchive brings the row back on its own.
    this.notify(archived ? `${who}, so the project stays in the list` : `${who}, so it is still archived there`, "warning");
  }

  /** Take a machine out of a project's pool: the project and its threads go from that machine. */
  async removeFromPool(machine: string, projectId: string): Promise<void> {
    await this.threadCommand({ type: "project.delete", projectId }, machine);
  }

  async createThread(machine: string, projectId: string) {
    const client = this.clients.get(machine);
    if (!client) return;
    const threadId = randomUUID();
    const sessionId = randomUUID();
    try {
      // A machine-wide default is the daemon's to apply: sending the client's
      // last-used mode here would silently override what the control panel says.
      const machineMode = this.state.machines.get(machine)?.info?.settings?.defaultPermissionMode ?? null;
      const mode = machineMode ? undefined : this.defaultPermissionMode;
      await client.command({ type: "thread.create", projectId, threadId, sessionId, ...(mode ? { permissionMode: mode } : {}) });
      await this.select({ machine, threadId });
      this.setFocus("composer");
      // The snapshot fetched by select() is authoritative about where the
      // daemon actually put the thread.
      const branch = this.state.view?.thread?.worktreePath ? this.state.view.thread.branch : null;
      if (branch) this.notify(`worktree on ${branch}`, "success");
    } catch (e: any) { this.notify(e.message, "error"); }
  }

  /**
   * Open a chat on `machine`: the covey chat (#247), or the chat of the fleet
   * or the project that `scope` names. The daemon makes it on the first call
   * and answers the same thread after, so this is the one route a key and a
   * click take. `setup` asks for the first-run chat (#252). Answers false
   * when it did not open, and else the checklist the daemon read for a new
   * first-run chat, or true.
   */
  async openChat(machine: string, o: { setup?: boolean; scope?: ChatScope } = {}): Promise<boolean | SetupRow[]> {
    const client = this.clients.get(machine);
    const name = machineLabel(this.state, machine);
    if (!client) { this.notify(chatOpenError("not connected", name, o.scope), "error"); return false; }
    try {
      const at = o.scope ? chatOpenCall(o.scope, machine) : null;
      const { threadId, setup } = at?.method === "chat.openScoped"
        ? { ...(await client.rpc("chat.openScoped", at.params)), setup: undefined }
        : await client.rpc("chat.open", o.setup ? { setup: true } : {});
      await this.select({ machine, threadId });
      this.setFocus("composer");
      return setup ?? true;
    } catch (e) { this.notify(chatOpenError(e instanceof Error ? e.message : String(e), name, o.scope), "error"); return false; }
  }

  // ---- first run (#252) ------------------------------------------------------

  /**
   * The first time this client meets its own machine, set the machine up
   * with the reader: open the covey chat with the checklist in it, and offer
   * the checklist as a pick.
   *
   * "First" is a device preference (`prefs.setupDone`), and it is written the
   * moment the question is asked, so it is asked once. A reader who already
   * has a project is not new, whatever the preference says: an update must
   * not greet a reader of a year with a first run, so the preference is set
   * with nothing shown.
   */
  private maybeFirstRun(machine: string, projects: Project[]) {
    if (this.config.prefs.setupDone || !isLoopbackUrl(machine)) return;
    this.config.prefs.setupDone = true;
    this.persist();
    if (projects.some((p) => !isChatProject(p))) return;
    // A new chat answers with the checklist it read, so it is not read twice:
    // one read can take seconds. A chat that already existed answers none.
    this.notify("reading this machine's setup…");
    void this.openChat(machine, { setup: true }).then((r) => {
      if (Array.isArray(r)) this.set({ setup: { machine, rows: r } });
      else if (r) void this.openSetup(machine);
    });
  }

  /** Read `machine`'s setup checklist, and hand it to the app to offer as a pick. */
  async openSetup(machine: string) {
    const client = this.clients.get(machine);
    const name = machineLabel(this.state, machine);
    if (!client) { this.notify(`${name} is not connected, so covey cannot read its setup`, "error"); return; }
    try {
      const { rows } = await client.rpc("machine.setup", {});
      this.set({ setup: { machine, rows } });
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      this.notify(/unknown method machine\.setup/.test(m) ? `${name} runs a covey from before the setup checklist: update it first` : `${name}: could not read the setup checklist: ${m}`, "error");
    }
  }

  /** The app took the checklist into a pick. */
  clearSetup() { if (this.state.setup) this.set({ setup: null }); }

  /**
   * Run one row's `!` command in the covey chat of `machine`, so the login's
   * output goes to the chat as a turn and the chat carries on from it.
   */
  async runSetupCommand(machine: string, command: string, size?: { cols: number; rows: number }) {
    if (!(await this.openChat(machine))) return;
    await this.runShell(command, size);
  }

  /** Live branch state for the new-thread prompt. Null when it cannot be read. */
  async projectGit(machine: string, projectId: string): Promise<ProjectGit | null> {
    const client = this.clients.get(machine);
    if (!client) return null;
    try { return await client.rpc("project.git", { projectId }); }
    catch (e: any) { this.notify(e.message, "error"); return null; }
  }

  // ---- machine control panel ------------------------------------------------

  /**
   * Put one model on a scope: one thread, a project on every machine of its
   * pool, every machine of a fleet, or every machine covey knows. Each machine
   * takes back the narrower choices inside the scope itself (`model.apply`).
   * One notice says what happened, and names each machine that did not take
   * it, because a write that landed on three machines of four is not done.
   */
  async applyModel(scope: ModelScope, target: ModelTarget, model: string | null, modelName: string | null, facts: ScopeFacts): Promise<void> {
    const sends: { machine: string; cmd: Parameters<MachineClient["command"]>[0] }[] = [];
    if (scope === "thread" && target.threadId) sends.push({ machine: target.machine, cmd: { type: "thread.setModel", threadId: target.threadId, model } });
    else if (scope === "project" && target.projectId) {
      const group = groupOfProject(this.state, target.machine, target.projectId);
      for (const x of group?.members ?? [{ machine: target.machine, projectId: target.projectId }]) sends.push({ machine: x.machine, cmd: { type: "model.apply", scope: "project", projectId: x.projectId, model } });
    } else {
      const machines = scope === "fleet" ? fleetMachines(this.state, target.fleet) : this.state.order;
      for (const m of machines) sends.push({ machine: m, cmd: { type: "model.apply", scope: "machine", model } });
    }
    const missed: { machine: string; why: string }[] = [];
    await Promise.all(sends.map(async ({ machine, cmd }) => {
      const client = this.clients.get(machine);
      const why = !client || this.state.machines.get(machine)?.conn !== "connected" ? "not connected"
        : await client.command(cmd).then(() => null, (e: any) => String(e?.message ?? "refused"));
      if (why) missed.push({ machine: machineLabel(this.state, machine), why });
    }));
    const n = modelApplyNotice(modelName, scope, facts, missed);
    this.notify(n.text, n.level);
  }

  /** Machine-wide defaults for new threads. Persisted by the daemon. */
  async setMachineDefaults(machine: string, patch: Partial<MachineSettings>) {
    await this.threadCommand({ type: "machine.settings", ...patch }, machine);
  }

  /** Change the decision model of one machine (#206). The fields given change; `null` clears it. */
  async setMachineDecisions(machine: string, decisions: DecisionPatch | null): Promise<string | null> {
    return this.threadCommand({ type: "machine.settings", decisions }, machine);
  }

  /** Write the decision model's key to one machine's secrets. The value goes in the command and nowhere else. */
  async setMachineKey(machine: string, name: string, value: string | null): Promise<string | null> {
    return this.threadCommand({ type: "machine.setSecrets", secrets: [{ key: name, value }] }, machine);
  }

  /**
   * Serve the web client from `machine`, or stop.
   *
   * One machine serves it, whatever fleet it is in. A phone keeps one
   * address, and two daemons that both answer it would each hold half the
   * reader's threads.
   * So turning it on here turns it off on every other connected machine
   * first. A machine the client cannot reach keeps its setting, and the
   * reader is told which one, so nothing is claimed that was not done.
   */
  async setWebServer(machine: string, on: boolean) {
    const name = (k: string) => this.state.machines.get(k)?.info?.name ?? this.state.machines.get(k)?.saved.name ?? k;
    if (on) {
      for (const [k, ms] of this.state.machines) {
        if (k === machine || !ms.info?.settings?.webEnabled) continue;
        if (ms.conn !== "connected") { this.notify(`${name(k)} also serves the web client and is not connected; stop it there when it is back`, "error"); continue; }
        await this.setMachineDefaults(k, { webEnabled: false });
        this.notify(`${name(k)}: web server stopped`);
      }
    }
    await this.setMachineDefaults(machine, { webEnabled: on });
    // Redundant in the ordinary case — a connected machine already has the
    // list — and kept because this is the one moment a reader is watching for
    // the page to come up with every machine on it.
    if (on) await this.syncPeers(machine);
    const at = this.state.machines.get(machine)?.info?.webAddresses?.find((a) => a.reachable)?.url;
    this.notify(on ? `${name(machine)}: web server on${at ? ` at ${at}` : ""}` : `${name(machine)}: web server off`, on ? "success" : "info");
  }

  // ---- fleets --------------------------------------------------------------

  /**
   * Put the client's record of a machine's fleet in step with the machine.
   *
   * Two things happen here, in this order. A machine the reader added to a
   * fleet is told so once, at its first `hello`, because a fleet is a setting
   * on that daemon and the daemon was not connected when the reader typed its
   * address. Then whatever the machine says is cached in `SavedMachine.fleet`,
   * which is what keeps the machine in its own fleet on the next start, while
   * it is still dialling and after it has gone offline.
   *
   * The machine always wins. The cache is read only when the machine has said
   * nothing, so a machine moved from another client is in its new fleet here
   * as soon as it answers.
   *
   * That rule is why **the default fleet is never written from here**. The
   * pick that adds a machine can only offer the fleets some connected machine
   * has already named, so on a second client, or after a fresh config, a
   * reader meeting a work machine for the first time has `covey` and a typed
   * name to choose between. Taking `covey` as an instruction would move that
   * machine out of `work` on every client — and the reader was answering
   * about a machine they had never seen. The default is "no opinion"; a
   * reader who means to move a machine into it says so from its own control
   * panel, where the machine is in front of them.
   */
  private settleFleet(ms: MachineState) {
    const want = ms.joining;
    if (want !== undefined) {
      delete ms.joining;
      if (!isDefaultFleet(want) && fleetKey(want) !== fleetKey(fleetOf(ms.info?.settings?.fleet))) {
        void this.setMachineDefaults(ms.key, { fleet: want });
        return;
      }
    }
    const now = fleetOf(ms.info?.settings?.fleet);
    const cached = isDefaultFleet(now) ? undefined : now;
    if (ms.saved.fleet === cached) return;
    if (cached === undefined) delete ms.saved.fleet; else ms.saved.fleet = cached;
    this.persist();
  }

  /**
   * Move a machine into a fleet, or back into the default one.
   *
   * The write goes to that daemon, so the machine has to be connected: every
   * client reads the fleet off the machine, and a note this client kept to
   * itself would put the same machine in two fleets on two screens.
   */
  async setMachineFleet(machine: string, fleet: string, quiet = false) {
    const ms = this.state.machines.get(machine);
    if (!ms) return;
    const name = ms.info?.name ?? ms.saved.name;
    if (ms.conn !== "connected") { this.notify(`${name} is not connected; covey cannot move a machine that is away`, "error"); return; }
    // What the machine would store, compared with what it stores now. Not the
    // fold key: `work` to `Work` writes a new name and is a rename a reader
    // can see, because the display name keeps the case they typed.
    const next = isDefaultFleet(fleet) ? null : fleetOf(fleet);
    if (next === (cleanFleet(ms.info?.settings?.fleet) ?? null)) return;
    await this.setMachineDefaults(machine, { fleet: next });
    // `quiet` is for a rename, which moves every machine of a fleet at once:
    // the notice has one row, and one sentence per machine would leave the
    // reader the last of them.
    if (!quiet) this.notify(`${name} is in ${fleetOf(fleet)}`, "success");
  }

  /** Every fleet this client can see, the default one first. */
  fleets(): string[] { return fleetsOf(this.state); }

  /**
   * The machines a phone can dial, for the page that `serving` serves.
   *
   * Every other machine this client knows, whatever fleet it is in, with a
   * URL the phone can reach. Every machine and not one fleet: the page is a
   * client, and a client shows the reader everything they have.
   * The client dials its own machine on loopback, and a phone that dialled
   * loopback would reach itself; that entry is rewritten to the machine's
   * tailnet name or address, taken from what the daemon said about itself.
   * A loopback machine that has no tailnet is left out: there is no address
   * to give. The serving machine itself is left out too; the page has it.
   */
  peersFor(serving: string): PeerMachine[] {
    const self = this.state.machines.get(serving);
    const out: PeerMachine[] = [];
    for (const [key, ms] of this.state.machines) {
      if (key === serving) continue;
      const id = ms.info?.machineId ?? ms.saved.machineId;
      if (id && self?.info?.machineId && id === self.info.machineId) continue;
      let url = ms.saved.url;
      if (isLoopbackUrl(url)) {
        const host = ms.info?.tailnetName ?? ms.info?.tailnetIps?.find((ip) => ip.includes("."));
        if (!host) continue;
        url = `ws://${host}:${new URL(ms.saved.url).port || DEFAULT_PORT}`;
      }
      out.push({ name: ms.info?.name ?? ms.saved.name, url, ...(ms.saved.token ? { token: ms.saved.token } : {}), ...(id ? { machineId: id } : {}) });
    }
    return out;
  }

  /**
   * Hand `machine` the list of the other machines this client holds, if it is
   * connected. Quiet on failure: the machine still works on its own.
   *
   * Every connected machine gets it, not only the one serving the page. The
   * page is one reader of the list and `covey threads` is the other:
   * an agent asks its own daemon which other machines run its project, and a
   * machine that serves no page is exactly where that question is asked.
   *
   * `machine.peers` was called `machine.fleet` before fleets took the word, so
   * a daemon that refuses the new name is asked again with the old one. Drop
   * the second call once no daemon that old is left.
   */
  async syncPeers(machine: string) {
    const client = this.clients.get(machine);
    if (!client || client.state !== "connected") return;
    const machines = this.peersFor(machine);
    try { await client.command({ type: "machine.peers", machines }); return; } catch { /* older daemon: try the old name */ }
    try { await client.command({ type: "machine.fleet", machines }); } catch { /* older still: the page dials one machine */ }
  }

  /**
   * Save the token a machine gives now, when this client saved another (#319).
   *
   * `covey token rotate` cannot reach this client's saved machines: it runs on
   * the machine, and this client is very often on another one. A client that
   * still connects — over the tailnet, which needs no token — asks the
   * machine for its token and saves it. Then the peer list this client sends
   * every machine carries the new token and not the old one, and a later dial
   * outside the tailnet still gets in. A machine saved with no token reaches
   * this client over the tailnet and is left with none.
   */
  private async learnToken(key: string): Promise<void> {
    const ms = this.state.machines.get(key);
    const client = this.clients.get(key);
    if (!ms?.saved.token || !client) return;
    let access: { token?: string } | undefined;
    try { access = await client.rpc("machine.access", {}); } catch { return; }
    if (!access?.token || access.token === ms.saved.token) return;
    // The client dials with `ms.saved`, and the file is written from
    // `config.machines`: two copies of one entry, so both learn it.
    const entry = this.config.machines.find((m) => m.url === ms.saved.url);
    ms.saved.token = access.token;
    if (entry) entry.token = access.token;
    this.persist();
    await this.syncPeerLists();
  }

  /** The list changed: every connected machine gets the new one. */
  private async syncPeerLists() {
    for (const [key, ms] of this.state.machines) if (ms.conn === "connected") await this.syncPeers(key);
  }

  /** What the daemon is running (checkout, branch, commit). Null if unreachable. */
  async machineSource(machine: string): Promise<MachineSource | null> {
    const client = this.clients.get(machine);
    if (!client) return null;
    try { return await client.rpc("machine.source", {}); }
    catch (e: any) { this.notify(this.machineError(machine, e), "error"); return null; }
  }

  /**
   * A daemon older than this TUI simply does not know these methods. Saying so
   * beats "unknown method machine.source", which reads like a bug.
   */
  private machineError(machine: string, e: any): string {
    const who = this.state.machines.get(machine)?.info?.name ?? machine;
    return e?.code === "unknown_method"
      ? `${who} runs an older daemon — run \`covey restart\` there first`
      : e?.message ?? String(e);
  }

  /**
   * Ask every connected machine what its turns cost inside a window. The TUI
   * cannot read a database on another machine, so each one answers for itself
   * and the overlay adds the answers up.
   *
   * The client owns the clock: it sends absolute instants, so machines in
   * different time zones still answer about the same period.
   */
  async loadUsage(window: number, groupBy: UsageGroupBy) {
    const { since, until } = usageWindow(window);
    const keys = this.state.order.filter((k) => this.state.machines.get(k)?.conn === "connected");
    this.setOverlay({ kind: "usage", window, groupBy, loading: true, reports: [], errors: [] });
    const answers = await Promise.all(keys.map(async (k) => {
      const client = this.clients.get(k);
      if (!client) return { machine: k, message: "not connected" };
      try { return await client.rpc("usage.report", { since, until, groupBy }); }
      catch (e: any) { return { machine: k, message: this.machineError(k, e) }; }
    }));
    // A window or grouping changed while the answers were in flight; that
    // request owns the overlay now.
    const ov = this.state.overlay;
    if (ov?.kind !== "usage" || ov.window !== window || ov.groupBy !== groupBy) return;
    this.setOverlay({
      kind: "usage", window, groupBy, loading: false,
      reports: answers.filter((a): a is UsageReport => "total" in a),
      errors: answers.filter((a): a is { machine: string; message: string } => "message" in a),
    });
  }

  /** Pull, rebuild and restart that machine's daemon. Progress arrives as pushes. */
  async updateMachine(machine: string) {
    const client = this.clients.get(machine);
    const ms = this.state.machines.get(machine);
    if (!client || !ms) return;
    try {
      ms.update = await client.rpc("machine.update", {});
      this.setOverlay({ kind: "update", machine });
    } catch (e: any) { this.notify(this.machineError(machine, e), "error"); }
  }

  /**
   * Run this `claude` on that machine from the next session on: a path, or
   * `null` for the first one the daemon finds. No restart.
   */
  async setClaudePath(machine: string, path: string | null): Promise<ClaudeInstall | null> {
    const client = this.clients.get(machine);
    const ms = this.state.machines.get(machine);
    if (!client || !ms) return null;
    try {
      const install = await client.rpc("machine.setClaude", { path });
      if (ms.info) ms.info = { ...ms.info, claudeInstall: install, ...(install.version ? { claudeCodeVersion: install.version } : {}) };
      this.touch();
      return install;
    } catch (e) { this.notify(this.machineError(machine, e), "error"); return null; }
  }

  /**
   * Run `claude update` on that machine. Progress arrives as pushes, so this
   * answers as soon as the run has started.
   */
  async updateClaude(machine: string) {
    const client = this.clients.get(machine);
    const ms = this.state.machines.get(machine);
    if (!client || !ms) return;
    try {
      ms.claudeInstall = await client.rpc("machine.updateClaude", {});
      this.setOverlay({ kind: "update", machine, claude: true });
    } catch (e) { this.notify(this.machineError(machine, e), "error"); }
  }

  /**
   * Every `claude` on that machine, with its version. Asked when the picker
   * opens, because each version is a process the daemon runs.
   */
  async claudeVersions(machine: string): Promise<ClaudeInstall | null> {
    const client = this.clients.get(machine);
    if (!client) return null;
    try { return await client.rpc("machine.claudeVersions", {}); }
    catch (e) { this.notify(this.machineError(machine, e), "error"); return null; }
  }

  /** Restart the daemon without updating. The client reconnects on its own. */
  async restartMachine(machine: string) {
    const client = this.clients.get(machine);
    if (!client) return;
    const ms = this.state.machines.get(machine);
    const who = ms?.info?.name ?? machine;
    try {
      await client.rpc("machine.restart", {});
      if (ms) ms.restarting = true;
      client.expectRestart();
      this.notify(`${who}: restarting the daemon…`);
    } catch (e: any) {
      // The daemon may drop the socket before the reply lands; that is the
      // restart happening, not a failure.
      if (e.message === "disconnected") { if (ms) ms.restarting = true; client.expectRestart(); this.notify(`${who}: restarting the daemon…`); }
      else this.notify(this.machineError(machine, e), "error");
    }
  }

  /**
   * Run a `!` command or a `/` command covey answers itself. `size` is the
   * pane a `!` command's screen would take; see `runPaneSize`.
   *
   * The caller keeps the draft until this answers true: a command that fails
   * says why in one line, and the reader still has what they wrote.
   *
   * @returns true when the daemon took the command.
   */
  async sendCommand(text: string, size?: { cols: number; rows: number }): Promise<boolean> {
    const v = this.state.view;
    const client = v && this.clients.get(v.machine);
    if (!v) return false;
    if (!client) { this.notify(unsentLine("not connected"), "error"); return false; }
    const own = coveyCommand(text);
    if (own) return this.runCoveyCommand(own.name);
    const shell = shellCommand(text);
    if (shell !== null) return this.runShell(shell, size);
    return false;
  }

  /**
   * Send a message. The composer empties at once, and the message goes into
   * the transcript as a local message, marked while it goes. The daemon's own
   * item takes its place when it arrives. A failure leaves it there with a
   * mark, its text, its files and its pastes, so the reader can send it again
   * (`retrySend`) or take it back to edit (`editSend`).
   *
   * @returns the local message, or null when no thread is open.
   */
  sendMessage(text: string): LocalMessage | null {
    const v = this.state.view;
    if (!v) return null;
    // The tag in the text is the file. Whatever lost its tag does not go.
    const attachments = this.syncAttachments(v.threadId, text);
    // A held paste is text, so it goes into the text — the chip reads as the
    // lines it stood for. Measured against the draft the reader sees, before
    // the lines go in, so a chip inside a pasted block is never read as one.
    const pastes = this.syncPastes(v.threadId, text);
    const full = expandPastes(text, pastes);
    const m = this.state.outbox.add({
      machine: v.machine, threadId: v.threadId, turnId: randomUUID(), draft: text, text: full, attachments,
      ...(pastes.length ? { pastes } : {}),
    });
    this.clearAttachments(v.threadId);
    this.clearPastes(v.threadId);
    this.set({ scrollFromBottom: 0, scrollAnchor: null });
    void this.deliver(m);
    return m;
  }

  /**
   * Send a message that failed, or that waited for the connection, again.
   * `m` names one on another thread; without it the open thread is meant.
   */
  retrySend(turnId: string, m?: LocalMessage): void {
    const v = this.state.view;
    const machine = m?.machine ?? v?.machine;
    const threadId = m?.threadId ?? v?.threadId;
    if (!machine || !threadId) return;
    const next = this.state.outbox.again(machine, threadId, turnId, randomUUID());
    if (!next) return;
    this.touch();
    void this.deliver(next);
  }

  /**
   * Take a message that did not send out of the transcript, for the composer.
   * The draft the reader typed since stays after it, under a blank line, and
   * its files and pastes join the ones the draft holds.
   *
   * @returns the new draft, or null when there is no such message.
   */
  editSend(turnId: string): string | null {
    const v = this.state.view;
    if (!v) return null;
    const m = this.state.outbox.find(v.machine, v.threadId, turnId);
    if (!m || m.state === "sending" || m.state === "sent") return null;
    this.state.outbox.remove(v.machine, v.threadId, turnId);
    const draft = mergeDraft(m.draft, this.draft(v.threadId));
    this.setDraft(v.threadId, draft);
    const held = this.attachments(v.threadId);
    this.setAttachments(v.threadId, [...m.attachments.filter((a) => !held.some((h) => h.tag === a.tag)), ...held]);
    const pasted = this.pastes(v.threadId);
    this.setPastes(v.threadId, [...(m.pastes ?? []).filter((p) => !pasted.some((h) => h.tag === p.tag)), ...pasted]);
    return draft;
  }

  /**
   * Send every message that waited for this machine's connection. A message
   * that waits never reached the daemon, so it cannot arrive twice.
   */
  sendWaiting(machine: string): void {
    for (const m of this.state.outbox.waiting(machine)) this.retrySend(m.turnId, m);
  }

  /** The newest message of the open thread that did not send, if any. */
  failedSend(): LocalMessage | undefined { return failedSendOf(this.state); }

  /** Send one local message, and say once why it failed. */
  private async deliver(m: LocalMessage): Promise<void> {
    // The message's own thread, not the open one: a message that waited may go
    // when the reader looks at another thread.
    const running = this.state.machines.get(m.machine)?.threads.get(m.threadId)?.latestTurn?.state === "running";
    const why = await this.state.outbox.deliver(m, (x) => {
      const client = this.clients.get(x.machine);
      if (!client) return Promise.reject(new Error("not connected"));
      const attachments = sendableAttachments(x.attachments);
      return client.command({ type: "turn.send", threadId: x.threadId, turnId: x.turnId, text: x.text, ...(attachments.length ? { attachments } : {}) });
    }, () => this.touchFromMachine());
    if (why === null) { if (running) this.notify("sent — the agent picks it up at its next tool call"); return; }
    if (why !== "not connected") this.notify(failedLine(why), "error");
  }

  /**
   * Run a `/` command covey answers itself (#16).
   *
   * The names are `COVEY_COMMANDS` in `@covey/client`, so a command that is
   * offered in the menu and not answered here is a row that does nothing: add
   * a case whenever you add an entry there.
   */
  private async runCoveyCommand(name: string): Promise<boolean> {
    const v = this.state.view;
    const client = v && this.clients.get(v.machine);
    if (!v || !client) return false;
    switch (name) {
      case "clear":
        try {
          await client.command({ type: "thread.clear", threadId: v.threadId });
          // The draft went with the command, so whatever it held goes too: a
          // chip for a file nothing will send is a chip the reader cannot use.
          this.clearAttachments(v.threadId);
          this.clearPastes(v.threadId);
          // Only "cleared": whether the next message renames the thread
          // depends on whose title it is, and this side cannot say without a
          // second copy of the daemon's rule.
          this.notify("cleared", "success");
          return true;
        } catch (e: any) { this.notify(e.message, "error"); return false; }
      default:
        this.notify(`/${name} is not a command covey answers`, "error");
        return false;
    }
  }

  async interrupt() {
    const v = this.state.view;
    const client = v && this.clients.get(v.machine);
    if (!v || !client) return;
    await client.command({ type: "turn.interrupt", threadId: v.threadId }).catch((e) => this.notify(e.message, "error"));
  }

  /**
   * Stop waiting on the tool calls in flight — ctrl+b. They keep running and
   * report back later; the turn gets on with the rest of its work now.
   */
  async background(toolUseId?: string) {
    const v = this.state.view;
    const client = v && this.clients.get(v.machine);
    if (!v || !client) return;
    const running = [...v.items.values()].filter((i) => i.kind === "tool" && i.status === "running" && !i.background);
    if (running.length === 0) { this.notify("no tool call is running", "error"); return; }
    try {
      await client.command({ type: "turn.background", threadId: v.threadId, ...(toolUseId ? { toolUseId } : {}) });
      this.notify(running.length === 1 ? `backgrounded ${(running[0] as any).summary}` : `backgrounded ${running.length} tool calls`, "success");
    } catch (e: any) {
      this.notify(e?.code === "unknown_method" || e?.code === "unsupported" ? `cannot background here: ${e.message}` : e.message, "error");
    }
  }

  /**
   * Fetch the page of items before the earliest loaded one. Scrolling back asks
   * for a full page; topping a short preview up to fill the pane asks for a
   * small one, so the common case stays cheap.
   */
  async loadOlder(limit = OLDER_PAGE) {
    const v = this.state.view;
    const client = v && this.clients.get(v.machine);
    if (!v || !client || !v.hasMore || v.loadingOlder) return;
    const minSeq = Math.min(...[...v.items.values()].map((i) => i.seq));
    v.loadingOlder = true; this.set({ view: { ...v } });
    try {
      const copy = client.state === "connected" ? undefined : this.state.machines.get(v.machine)?.copy;
      const snap = copy ? await this.copyPage(copy, v.threadId, limit, minSeq) : await client.rpc("thread.snapshot", { threadId: v.threadId, limit, beforeSeq: minSeq });
      if (this.state.view?.threadId !== v.threadId) return;
      for (const it of snap.items) if (!v.items.has(it.id)) v.items.set(it.id, it);
      v.hasMore = snap.hasMore;
    } catch (e: any) { this.notify(e.message, "error"); }
    v.loadingOlder = false;
    this.set({ view: { ...v } });
  }

  async toggleDiff(turnId?: string) {
    if (this.state.diffView) { this.set({ diffView: null }); return; }
    const v = this.state.view;
    const client = v && this.clients.get(v.machine);
    if (!v || !client) return;
    // The shell steps aside, because the two want the same place. Shut, not
    // ended: the shell keeps running on the daemon, as it does for every other
    // way of leaving the panel.
    //
    // No key reaches here while the shell is open — it takes every key before
    // the focus is even consulted, so cmd+d, the palette and the sidebar's `d`
    // are all its own. This is here so that "the two are never both set" is a
    // rule both setters keep, rather than one setter plus a property of the key
    // routing, which is the half most likely to change.
    this.set({ diffView: { threadId: v.threadId, loading: true, diff: null, scroll: 0 }, ...this.hideTerminal() });
    try {
      const diff = await client.rpc("turn.diff", { threadId: v.threadId, turnId });
      const cur = this.state.diffView as AppState["diffView"];
      if (cur?.threadId === v.threadId) this.set({ diffView: { threadId: v.threadId, loading: false, diff, scroll: 0 } });
    } catch (e: any) { this.notify(e.message, "error"); this.set({ diffView: null }); }
  }
  setDiffScroll(n: number) { if (this.state.diffView) this.set({ diffView: { ...this.state.diffView, scroll: Math.max(0, n) } }); }

  // ---- the thread's shell (#10) ---------------------------------------------

  /**
   * ctrl+` : show the thread's shell, or hide it again.
   *
   * Hiding does not end the shell. The shell runs on the daemon, in the
   * thread's directory, and a reader who glances at the transcript and comes
   * back wants the directory they had walked to and the build they left
   * running — so the panel is shut and the state is kept, and `endTerminal` is
   * the only thing that lets go.
   */
  async toggleTerminal() {
    const term = this.state.terminal;
    if (term && term.open) { this.set({ terminal: { ...term, open: false } }); return; }
    const v = this.state.view;
    const client = v && this.clients.get(v.machine);
    if (!v || !client) { this.notify("open a thread first", "error"); return; }
    // The diff goes, for the same reason the shell goes when the diff opens:
    // one place, and the reader just asked for this one. Cleared only where
    // the shell really opens, so a refusal leaves the screen as it was.
    // The same shell, still running: show it again and do not ask the daemon.
    if (term && !term.ended && term.machine === v.machine && term.threadId === v.threadId) {
      this.set({ terminal: { ...term, open: true }, diffView: null });
      void this.resizeTerminal();
      return;
    }
    try {
      const info = await client.rpc("terminal.open", { threadId: v.threadId, cols: this.termCols, rows: this.termRows });
      const log = new AnsiLog(TERMINAL_ROWS);
      if (info.scrollback) log.write(info.scrollback);
      this.set({
        terminal: {
          machine: v.machine, threadId: v.threadId, terminalId: info.terminalId, open: true,
          cwd: info.cwd, shell: info.shell, busy: info.busy, exitCode: info.exitCode,
          log, logGen: log.generation, draft: "", caret: 0, scroll: 0, history: [], historyAt: null, ended: false,
        },
        diffView: null,
      });
    } catch (e: any) { this.notify(`shell: ${e.message}`, "error"); }
  }

  /** Run what the reader typed, or hand it to whatever is already running. */
  async sendTerminal() {
    const term = this.state.terminal;
    const client = term && this.clients.get(term.machine);
    if (!term || !client || term.ended) return;
    const line = term.draft;
    // The echo is covey's, because there is no pty to echo for us. It goes in
    // before the command runs, so the output lands under the line that caused
    // it rather than above it.
    if (!term.busy) term.log.write(echoLine(term.cwd, line));
    const history = !term.busy && line.trim() !== "" && term.history[term.history.length - 1] !== line
      ? [...term.history, line].slice(-TERMINAL_HISTORY)
      : term.history;
    this.set({
      terminal: {
        ...term, draft: "", caret: 0, history, historyAt: null, scroll: 0,
        busy: term.busy || line.trim() !== "", logGen: term.log.generation,
      },
    });
    try { await client.rpc("terminal.input", { terminalId: term.terminalId, data: line + "\n" }); }
    catch (e: any) { this.notify(`shell: ${e.message}`, "error"); }
  }

  /** ctrl+c in the panel: interrupt what is running. */
  async interruptTerminal() {
    const term = this.state.terminal;
    const client = term && this.clients.get(term.machine);
    if (!term || !client || !term.busy) return;
    // Covey writes the `^C` a terminal would have echoed, so the reader can see
    // where in the output they pressed it.
    term.log.write("^C\n");
    this.set({ terminal: { ...term, logGen: term.log.generation, scroll: 0 } });
    try { await client.rpc("terminal.signal", { terminalId: term.terminalId, signal: "int" }); }
    catch (e: any) { this.notify(`shell: ${e.message}`, "error"); }
  }

  /** ctrl+d on an empty line: end the shell, as it does in any shell. */
  async endTerminal() {
    const term = this.state.terminal;
    const client = term && this.clients.get(term.machine);
    this.set({ terminal: null });
    if (!term || !client) return;
    try { await client.rpc("terminal.close", { terminalId: term.terminalId }); } catch { /* it was already gone */ }
  }

  /** The shell put away, for a caller that is taking the place it was in. */
  private hideTerminal(): Partial<AppState> {
    const term = this.state.terminal;
    return term?.open ? { terminal: { ...term, open: false } } : {};
  }

  setTerminalDraft(draft: string, caret: number) {
    const term = this.state.terminal;
    if (!term) return;
    this.set({ terminal: { ...term, draft, caret: Math.max(0, Math.min(draft.length, caret)) } });
  }

  setTerminalScroll(n: number) {
    const term = this.state.terminal;
    if (!term) return;
    this.set({ terminal: { ...term, scroll: Math.max(0, n) } });
  }

  /**
   * Walk the commands run here. `dir` is -1 for older and 1 for newer.
   *
   * The panel keeps its own list rather than reading the composer's
   * (`history.ts`): what a reader typed at a shell and what they said to an
   * agent are two vocabularies, and one list would offer each in the other's
   * place.
   */
  recallTerminal(dir: -1 | 1) {
    const term = this.state.terminal;
    if (!term || term.history.length === 0) return;
    const at = term.historyAt ?? term.history.length;
    const next = Math.max(0, Math.min(term.history.length, at + dir));
    const draft = next === term.history.length ? "" : term.history[next]!;
    this.set({ terminal: { ...term, historyAt: next, draft, caret: draft.length } });
  }

  clearTerminal() {
    const term = this.state.terminal;
    if (!term) return;
    term.log.clear();
    this.set({ terminal: { ...term, logGen: term.log.generation, scroll: 0 } });
  }

  /**
   * Tell the shell how wide the panel is.
   *
   * There is no pty, so this reaches the next command and not the one running
   * — which is the whole of what a resize can mean through a pipe. Sent on
   * open and on a resize, and never per keystroke.
   */
  async resizeTerminal(cols?: number, rows?: number) {
    if (cols !== undefined) this.termCols = cols;
    if (rows !== undefined) this.termRows = rows;
    const term = this.state.terminal;
    const client = term && this.clients.get(term.machine);
    if (!term || !client || term.ended) return;
    try { await client.rpc("terminal.resize", { terminalId: term.terminalId, cols: this.termCols, rows: this.termRows }); }
    catch { /* a shell that went away says so through its own exit event */ }
  }

  /**
   * One thing the shell said.
   *
   * `setFromMachine`, like every other callback a daemon drives: a `pnpm test`
   * writes faster than a screen can paint, and a paint per chunk is the
   * reader's keyboard spent on output they cannot read that fast anyway.
   */
  private applyTerminal(terminalId: string, ev: TerminalEvent) {
    if (this.state.run?.terminalId === terminalId) return this.applyRun(ev);
    const term = this.state.terminal;
    if (!term || term.terminalId !== terminalId) return;
    switch (ev.kind) {
      case "output":
        term.log.write(ev.data);
        this.setFromMachine({ terminal: { ...term, logGen: term.log.generation } });
        return;
      case "ran":
        this.setFromMachine({ terminal: { ...term, busy: false, exitCode: ev.exitCode, cwd: ev.cwd, logGen: term.log.generation } });
        return;
      case "exit": {
        term.log.write(`\n[the shell ended${ev.signal ? ` on ${ev.signal}` : ev.code === null ? "" : ` with status ${ev.code}`}]\n`);
        this.setFromMachine({ terminal: { ...term, ended: true, busy: false, logGen: term.log.generation } });
        return;
      }
    }
  }

  // ---- a `!` command from the composer ---------------------------------------

  /**
   * Run `!command` in the thread's directory, on the daemon's machine.
   *
   * The daemon records it as a `shell` item and streams its bytes here. The
   * screen is sized to the pane it would take, so a program that draws one
   * fits it from its first frame.
   */
  private async runShell(command: string, size?: { cols: number; rows: number }): Promise<boolean> {
    const v = this.state.view;
    const client = v && this.clients.get(v.machine);
    if (!v || !client) return false;
    if (!command) { this.notify("write a command after the !", "warning"); return false; }
    if (size) { this.runCols = size.cols; this.runRows = size.rows; }
    try {
      // A copy: a layout while the request is on the wire moves `runCols`,
      // and the screen must be the size the pty was given.
      const sent = { cols: this.runCols, rows: this.runRows };
      const r = await client.rpc("shell.run", { threadId: v.threadId, command, ...sent });
      this.runSizing.started(r.terminalId, sent);
      this.set({
        run: {
          machine: v.machine, threadId: v.threadId, terminalId: r.terminalId, itemId: r.itemId, command,
          screen: new TermScreen(sent.cols, sent.rows), gen: 0, shown: null,
        },
        scrollFromBottom: 0, scrollAnchor: null,
      });
      // The pane may have moved while the request was on the wire.
      this.sendRunSize(r.terminalId, this.runSizing.layout(r.terminalId, { cols: this.runCols, rows: this.runRows }));
      return true;
    } catch (e) { this.notify(`!${command}: ${(e as Error).message}`, "error"); return false; }
  }

  /** Which `!` commands this client sets the size of (`RunSizing`): the ones it started, or typed into last. */
  private runSizing = new RunSizing();

  /** Terminal ids with a `shell.attach` in flight, so a burst of upserts asks once. */
  private attachingRuns = new Set<string>();

  /**
   * Attach to a `!` command this client did not start (#253): one started
   * from the page or the phone, or one that was running when this client
   * started. The daemon says it needs the panel, so its screen takes the pane
   * as the client's own command would.
   */
  private adoptRun() {
    const v = this.state.view;
    if (!v) return;
    const item = liveShellRun(v.items.values());
    if (!item?.terminalId || this.state.run?.terminalId === item.terminalId) return;
    void this.attachRun({ machine: v.machine, threadId: v.threadId, terminalId: item.terminalId, itemId: item.id, command: item.command, shown: null });
  }

  /**
   * The socket to `machine` is back. A `!` command keeps running on the
   * daemon while the client is away, but the new socket holds no
   * subscription to its stream, so the screen froze where the old one
   * stopped. Attach again and paint the screen the command has now (#253).
   */
  private reattachRun(machine: string) {
    const run = this.state.run;
    if (run?.machine === machine) void this.attachRun(run);
  }

  /**
   * Subscribe to a running `!` command and build its screen from the
   * scrollback. The answer holds every byte up to the subscription, so the
   * screen is built new rather than written over the one held: that one may
   * already hold part of the same bytes.
   */
  private async attachRun(r: { machine: string; threadId: string; terminalId: string; itemId: string; command: string; shown: boolean | null }) {
    const client = this.clients.get(r.machine);
    if (!client || this.attachingRuns.has(r.terminalId)) return;
    this.attachingRuns.add(r.terminalId);
    try {
      const a = await client.rpc("shell.attach", { terminalId: r.terminalId });
      // The reader may have started another command, or the screen may have
      // gone with its thread, while the answer was on the wire.
      const now = this.state.run;
      if (now && now.terminalId !== r.terminalId) return;
      this.runSizing.attached(r.terminalId, { cols: a.cols, rows: a.rows });
      const screen = new TermScreen(a.cols, a.rows);
      screen.write(a.scrollback, () => {
        const cur = this.state.run;
        if (cur?.terminalId === r.terminalId) this.setFromMachine({ run: { ...cur, gen: cur.gen + 1 } });
      });
      this.setFromMachine({ run: { machine: r.machine, threadId: r.threadId, terminalId: r.terminalId, itemId: r.itemId, command: r.command, screen, gen: 0, shown: r.shown } });
      // The screen is the pty's size. Only the client that holds the size
      // gives it this pane's, so an attach never redraws another client's screen.
      this.sendRunSize(r.terminalId, this.runSizing.layout(r.terminalId, { cols: this.runCols, rows: this.runRows }));
    } catch {
      // The command ended while the client was away: the item says how.
      if (this.state.run?.terminalId === r.terminalId) this.setFromMachine({ run: null });
    } finally {
      this.attachingRuns.delete(r.terminalId);
    }
  }

  /** One thing the `!` command wrote, or its end. */
  private applyRun(ev: TerminalEvent) {
    const run = this.state.run!;
    if (ev.kind === "output") {
      run.screen.write(ev.data, () => {
        const now = this.state.run;
        if (now?.terminalId === run.terminalId) this.setFromMachine({ run: { ...now, gen: now.gen + 1 } });
      });
      return;
    }
    // Another client, or this one, resized the pty: paint at the size it has.
    if (ev.kind === "resize") {
      this.runSizing.resized(run.terminalId, ev);
      run.screen.resize(ev.cols, ev.rows);
      this.setFromMachine({ run: { ...run, gen: run.gen + 1 } });
      return;
    }
    // The item says how it ended; the transcript is back the moment it does.
    if (ev.kind === "exit") { this.runSizing.forget(run.terminalId); this.setFromMachine({ run: null }); }
  }

  /**
   * ctrl+` while a `!` command runs: put its screen away, or bring it back.
   * Returns false when there is no command here, so the key opens the shell.
   */
  toggleRun(): boolean {
    const run = this.state.run;
    const v = this.state.view;
    if (!run || v?.threadId !== run.threadId || v.machine !== run.machine) return false;
    // The item says it ended, and no exit event will come: the daemon that ran
    // it restarted. Let go of the screen, and let the key open the shell.
    const item = v.items.get(run.itemId);
    if (item && (item.kind !== "shell" || item.status !== "running")) { this.set({ run: null }); return false; }
    this.set({ run: { ...run, shown: !runShown(this.state) }, ...(this.state.terminal?.open ? { terminal: { ...this.state.terminal, open: false } } : {}) });
    return true;
  }

  /** Keys for the program, exactly as a terminal would send them. */
  runInput(data: string) {
    const run = this.state.run;
    const client = run && this.clients.get(run.machine);
    if (!run || !client || !data) return;
    // The reader is typing here, so this pane is the screen they use: it takes the size.
    this.sendRunSize(run.terminalId, this.runSizing.typed(run.terminalId, { cols: this.runCols, rows: this.runRows }));
    client.rpc("terminal.input", { terminalId: run.terminalId, data }).catch((e: Error) => this.notify(`!${run.command}: ${e.message}`, "error"));
  }

  /** Ask the daemon for a size. The screen follows when the daemon's `resize` comes back. */
  private sendRunSize(terminalId: string, size: { cols: number; rows: number } | null) {
    const run = this.state.run;
    const client = run && this.clients.get(run.machine);
    if (!size || !client || run.terminalId !== terminalId) return;
    client.rpc("terminal.resize", { terminalId, ...size }).catch(() => { /* it ended, and says so itself */ });
  }

  /**
   * The size of the pane a `!` command's screen would take. Told on every
   * layout, and passed on to a running program, which reads it as a
   * terminal window resized — the kernel sends it SIGWINCH.
   */
  setRunSize(cols: number, rows: number) {
    if (cols === this.runCols && rows === this.runRows) return;
    this.runCols = cols;
    this.runRows = rows;
    const run = this.state.run;
    if (run) this.sendRunSize(run.terminalId, this.runSizing.layout(run.terminalId, { cols, rows }));
  }

  async cancelQueued(turnId: string) {
    const v = this.state.view;
    if (!v) return;
    await this.threadCommand({ type: "turn.cancelQueued", threadId: v.threadId, turnId });
  }

  pendingRequest(): TimelineItem | null {
    const v = this.state.view;
    if (!v) return null;
    for (const it of [...v.items.values()].sort((a, b) => a.seq - b.seq)) {
      if ((it.kind === "approval" || it.kind === "question") && it.status === "pending") return it;
    }
    return null;
  }

  async respondApproval(behavior: "allow" | "deny", always = false) {
    const v = this.state.view; const it = this.pendingRequest();
    const client = v && this.clients.get(v.machine);
    if (!v || !client || !it || it.kind !== "approval") return;
    await client.command({ type: "approval.respond", threadId: v.threadId, requestId: it.requestId, behavior, ...(always ? { updatedPermissions: it.suggestions } : {}) }).catch((e) => this.notify(e.message, "error"));
  }

  /** One answer for each question on the pending item, in order. */
  async respondQuestion(answers: string[]) {
    const v = this.state.view; const it = this.pendingRequest();
    const client = v && this.clients.get(v.machine);
    if (!v || !client || !it || it.kind !== "question") return;
    // `answer` carries the first one as well, so a daemon that predates the
    // list still answers a single question.
    await client.command({ type: "question.respond", threadId: v.threadId, requestId: it.requestId, answer: answers[0] ?? "", answers }).catch((e) => this.notify(e.message, "error"));
  }

  /**
   * Run the action of a link the reader clicked and confirmed (#277). The
   * daemon's answer is a note in the thread; this says the same on the
   * notice line, or says why it did not run.
   */
  async runAction(machine: string, threadId: string, label: string, action: string): Promise<void> {
    const client = this.clients.get(machine);
    if (!client) { this.notify("that machine is not connected", "error"); return; }
    this.notify(`running ${label}…`);
    try {
      await client.runAction(threadId, action);
      this.notify(`${label}: done`, "success");
    } catch (e: unknown) {
      this.notify(e instanceof Error ? e.message : `${label} did not run`, "error");
    }
  }

  /**
   * Send a command about a thread. The refusal is put on the notice line and
   * also returned, because a caller that says "done" afterwards must first
   * know that the command went through. Null means it did.
   */
  async threadCommand(cmd: Parameters<MachineClient["command"]>[0], machine?: string, timeoutMs?: number): Promise<string | null> {
    const key = machine ?? this.state.selected?.machine;
    const client = key && this.clients.get(key);
    if (!client) return "no machine";
    try {
      await client.command(cmd, timeoutMs);
      return null;
    } catch (e: any) {
      const msg = e?.message ?? "the machine refused the command";
      this.notify(msg, "error");
      return msg;
    }
  }

  /**
   * Rewind a thread to before a turn: the files, the conversation and the
   * transcript. The daemon refuses while the thread is busy ("interrupt the
   * running turn first"), and that refusal is an ordinary answer — it is
   * already on the notice line. Thus only a command that went through says
   * "reverted". Both routes to a rewind, `ctrl+k` and `esc` `esc`, come here.
   */
  async revertTurn(threadId: string, turnId: string): Promise<boolean> {
    const err = await this.threadCommand({ type: "turn.revert", threadId, turnId });
    if (err) return false;
    this.notify("reverted", "success");
    return true;
  }

  /** Move the selected thread to another machine + project. */
  async moveThread(from: { machine: string; threadId: string }, to: { machine: string; projectId?: string; url?: string }) {
    const src = this.clients.get(from.machine); const dst = this.clients.get(to.machine);
    const dstInfo = this.state.machines.get(to.machine)?.info;
    if (!src || !dst || !dstInfo) { this.notify("both machines must be connected", "error"); return; }
    try {
      this.notify("exporting thread…");
      const exp = await src.rpc("thread.export", { threadId: from.threadId });
      this.notify(`importing on ${dstInfo.name}…`);
      // An import may clone first, and a clone gets the daemon's ten minutes.
      const r = await dst.rpc("thread.import", { export: exp, projectId: to.projectId, url: to.url }, CLONE_WAIT_MS);
      await src.rpc("thread.markMoved", { threadId: from.threadId, machineId: dstInfo.machineId, newThreadId: r.threadId });
      this.notify(`moved to ${dstInfo.name}`, "success");
      await this.select({ machine: to.machine, threadId: r.threadId });
    } catch (e: any) { this.notify(`move failed: ${e.message}`, "error"); }
  }

  /** A machine as the chat's move reads it, or null when it is not connected. */
  chatSide(key: string): ChatSide | null {
    const m = this.state.machines.get(key);
    if (!m?.info || m.conn !== "connected") return null;
    return { name: m.info.name, machineId: m.info.machineId, fleet: m.info.settings?.fleet, projects: [...m.projects.values()], threads: [...m.threads.values()] };
  }

  /** Whether the chat on `from` may move to `to`: the plan, or the sentence that refuses it. */
  planChatMove(from: string, to: string, want?: string): ChatMovePlan | { error: string } {
    const a = this.chatSide(from); const b = this.chatSide(to);
    if (!a || !b) return { error: "both machines must be connected" };
    const plan = planChatMove(a, b, want);
    // The terminal can wait no better than the chat's own command can, and a
    // reader who is looking at a running chat can interrupt it: that is theirs to decide.
    if (!("error" in plan) && plan.busy) return { error: "the chat is working. Wait for its turn to end, or interrupt it, and move it then" };
    return plan;
  }

  /**
   * Move a chat (#270): the one that holds the thread `want`, else the covey chat. The reader has already said yes to the plan's
   * summary. The chat's connection and the target's carry the move; the old
   * copy is deleted last, so a failure leaves the chat where it was.
   */
  async moveChat(from: string, to: string, want?: string) {
    const src = this.clients.get(from); const dst = this.clients.get(to);
    const plan = this.planChatMove(from, to, want);
    if ("error" in plan) { this.notify(plan.error, "error"); return; }
    const names = { from: this.chatSide(from)!.name, to: this.chatSide(to)!.name };
    if (!src || !dst) { this.notify("both machines must be connected", "error"); return; }
    const call = (c: MachineClient): ChatCall => ({ call: (m, p, t) => c.rpc(m as RpcMethodName, p as never, t) as Promise<unknown> });
    try {
      this.notify(`moving the chat to ${names.to}…`);
      const moved = await moveChat(call(src), call(dst), plan, names);
      this.notify(`the chat is on ${names.to}`, "success");
      await this.select({ machine: to, threadId: moved.threadId });
    } catch (e) { this.notify(`move failed: ${e instanceof Error ? e.message : String(e)}`, "error"); }
  }

  /**
   * Read one directory under the open thread for the `@` menu, once. The
   * listing is kept for as long as the thread is open: a mention is typed in
   * seconds, and a request per keystroke over a tailnet is not worth the
   * newer answer.
   */
  async loadDir(dir: string) {
    const v = this.state.view;
    if (!v || v.dirs.has(dir)) return;
    const client = this.clients.get(v.machine);
    if (!client) return;
    const threadId = v.threadId;
    v.dirs.set(dir, { entries: [], loading: true, truncated: false, error: null });
    this.touch();
    const put = (l: DirListing) => {
      const cur = this.state.view;
      if (!cur || cur.threadId !== threadId) return;
      cur.dirs.set(dir, l);
      this.set({ view: { ...cur } });
    };
    try {
      const r = await client.rpc("thread.listDir", { threadId, dir });
      put({ entries: r.entries, loading: false, truncated: r.truncated, error: null });
    } catch (e: any) {
      put({ entries: [], loading: false, truncated: false, error: e.message });
    }
  }

  // ---- runs ----------------------------------------------------------------

  /** The run record, from the machine whose daemon stores it. */
  run(machine: string, runId: string): Run | null {
    return this.state.machines.get(machine)?.runs.get(runId) ?? null;
  }

  /** The member under an id, and the machine key its thread lives on. */
  member(machine: string, runId: string, memberId: string): RunMember | null {
    return this.run(machine, runId)?.members.find((m) => m.id === memberId) ?? null;
  }

  /** The client key for a machine id, across every machine this client holds. */
  machineKeyOf(machineId: string): string | null {
    for (const k of this.state.order) if (this.state.machines.get(k)?.info?.machineId === machineId) return k;
    return null;
  }

  /** A machine's name, for a run row that names a machine it may not be on. */
  machineNameOf(machineId: string): string {
    const k = this.machineKeyOf(machineId);
    return (k && this.state.machines.get(k)?.info?.name) || machineId.slice(0, 8);
  }

  /**
   * The machines a run may put work on: connected, with a checkout of the same
   * repository, and reporting what they are made of.
   *
   * A machine whose daemon predates `resources` is still offered — it just
   * counts as one core and one member at a time, because guessing bigger is
   * how a Pi ends up with ten agents on it.
   */
  placementMachines(pool: string | null, fleet?: string): PlacementMachine[] {
    const out: PlacementMachine[] = [];
    for (const key of this.state.order) {
      const m = this.state.machines.get(key);
      if (!m || m.conn !== "connected" || !m.info) continue;
      // Work never lands outside its own fleet. A run started on a work
      // machine places on work machines, however many personal ones hold a
      // clone of the same repository.
      if (fleet !== undefined && fleetKey(machineFleet(this.state, key)) !== fleetKey(fleet)) continue;
      // A machine may hold the repository twice: a clone, and a checkout from
      // before projects were clones. Work goes to the clone. A project of the
      // same repository on another base branch is not in this pool at all —
      // its threads start from another commit.
      const held = [...m.projects.values()].filter((p) => pool ? projectPool(p) === pool : false);
      const project = held.find((p) => p.kind === "clone") ?? held[0];
      if (!project) continue;
      const r = m.info.resources;
      out.push({
        key,
        machineId: m.info.machineId,
        name: m.info.name,
        os: m.info.os,
        arch: m.info.arch,
        tools: [...new Set((r?.tools ?? []).map((t) => t.name))],
        cpuCount: r?.cpuCount ?? 1,
        concurrency: r?.concurrency ?? 1,
        tmpDir: r?.tmpDir ?? "/tmp",
        projectId: project.id,
      });
    }
    return out;
  }

  /**
   * The connected machines of a repository's pool, in the order a run would
   * place on them: the fastest with room first. A new thread goes to the
   * first one unless the reader says otherwise, so a thread and a run land
   * by one rule.
   */
  rankedPool(pool: string | null, fleet?: string): PlacementMachine[] {
    return rankMachines(this.placementMachines(pool, fleet), this.membersPerMachine());
  }

  /** What each machine carries in run members, by machine id. */
  machineLoad(): Map<string, number> { return this.membersPerMachine(); }

  /**
   * The machines to ask about repositories: the connected ones whose daemon
   * found `gh`, in sidebar order. The token lives on the machine, so the
   * client cannot ask GitHub itself. A `gh` on the path is not a `gh` that is
   * logged in, so the caller tries them in turn.
   */
  ghMachines(fleet?: string): string[] {
    return this.state.order.filter((k) => {
      const m = this.state.machines.get(k);
      if (fleet !== undefined && fleetKey(machineFleet(this.state, k)) !== fleetKey(fleet)) return false;
      return m?.conn === "connected" && m.info?.resources?.tools.some((t) => t.name === "gh");
    });
  }

  /** One request to a machine, with a machine that cannot answer read as `fallback` and the reason in the notice or the result. */
  private async ask<M extends RpcMethodName, R>(machine: string, method: M, params: RpcMethods[M]["params"], onError: (message: string) => R, timeoutMs?: number): Promise<RpcMethods[M]["result"] | R> {
    const client = this.clients.get(machine);
    if (!client) return onError("not connected");
    try { return await client.rpc(method, params, timeoutMs); }
    catch (e: any) { return onError(this.machineError(machine, e)); }
  }

  /**
   * The repositories the user can reach, read through `gh` on the first
   * machine that answers. The answer is kept for a minute: the pick opens
   * more than once a session, and the list changes on the order of days.
   */
  async listRepos(fleet?: string): Promise<{ repos: RepoInfo[]; error: string | null; machine: string | null }> {
    // The list belongs to the fleet it was read in. A work machine's `gh` is
    // logged in as somebody else and lists other repositories, so one cache
    // for both would offer the reader work repositories to clone at home.
    const ck = fleet === undefined ? "" : fleetKey(fleet);
    const hit = this.repoCache.get(ck);
    if (hit && Date.now() - hit.at < REPO_CACHE_MS) return hit.value;
    const machines = this.ghMachines(fleet);
    let last: { repos: RepoInfo[]; error: string | null; machine: string | null } =
      { repos: [], error: `no connected machine${fleet === undefined ? "" : ` in ${fleet}`} has gh`, machine: null };
    for (const machine of machines) {
      const r = await this.ask(machine, "repos.list", {}, (error) => ({ repos: [], error }), REPO_LIST_WAIT_MS);
      last = { ...r, machine };
      if (!r.error) break;
    }
    if (!last.error) this.repoCache.set(ck, { at: Date.now(), value: last });
    return last;
  }

  /** The repository list per fleet, by `fleetKey`. One read a minute each. */
  private repoCache = new Map<string, { at: number; value: { repos: RepoInfo[]; error: string | null; machine: string | null } }>();

  /**
   * The branches of a repository, read with `git ls-remote` on `machine`, or
   * on the first connected machine when none is named. A remote that cannot
   * be read is an `error` and an empty list, never a throw: the pick that
   * asked falls back to the default branch.
   */
  async listBranches(url: string, machine: string | null = null): Promise<RemoteBranches> {
    const on = machine ?? this.state.order.find((k) => this.state.machines.get(k)?.conn === "connected") ?? null;
    if (!on) return { branches: [], defaultBranch: null, error: "no connected machine" };
    return this.ask(on, "repos.branches", { url }, (error) => ({ branches: [], defaultBranch: null, error }), REPO_LIST_WAIT_MS);
  }

  /** Make a repository on GitHub through `gh` on `machine`; null, with a notice, when it could not. */
  async createRepo(machine: string, o: { name: string; visibility: "private" | "public"; description?: string; empty?: boolean }): Promise<{ nameWithOwner: string; cloneUrl: string } | null> {
    this.repoCache.clear();
    return this.ask(machine, "repos.create", o, (message) => { this.notify(message, "error"); return null; });
  }

  /** Read the issues a task list names, with `gh` in that machine's checkout. */
  async runIssues(machine: string, projectId: string, numbers: number[]): Promise<{ issues: RunIssue[]; error: string | null }> {
    return this.ask(machine, "run.issues", { projectId, numbers }, (error) => ({ issues: [], error }));
  }

  /**
   * Start a run: place every task, give every member its own port and
   * directories, and write the record on this machine's daemon.
   *
   * Nothing is dispatched here. The operator reads the placement and may move a
   * member before any agent starts, because placement that cannot be overridden
   * will be wrong on the first run that matters.
   */
  async createRun(o: {
    machine: string;
    name: string;
    goal: string;
    tasks: RunTask[];
    /** The pool its members work in — `projectPool` of the project. */
    pool: string | null;
    briefTemplate?: string;
    /** The run's id. Supplied only by a test that needs a known one. */
    runId?: string;
  }): Promise<string | null> {
    const client = this.clients.get(o.machine);
    if (!client) { this.notify("start a run from a connected machine", "error"); return null; }
    // A run is its machine's fleet's, so its members are too.
    const machines = this.placementMachines(o.pool, machineFleet(this.state, o.machine));
    if (machines.length === 0) { this.notify("no connected machine in this fleet has a checkout of this project", "error"); return null; }
    const runId = o.runId ?? randomUUID();
    // Placed against what every other run's live members already hold, the same
    // way `addTasks` is. A machine's concurrency limit is the machine's, not
    // each run's: two runs started in a row would otherwise both fill the Mac
    // to its limit and put twice the limit on it.
    const placed = placeTasks(o.tasks, machines, this.membersPerMachine());
    const byId = new Map(machines.map((m) => [m.machineId, m]));
    const ports = allocatePorts(runId, placed.length, this.portsInUse());
    const members = placed.map((p, i) => {
      // A task no machine can take still gets a member, on the fastest machine,
      // so the operator sees it and decides. Dropping it silently is how a task
      // goes missing from a run of twenty.
      const target = (p.machineId && byId.get(p.machineId)) || machines[0]!;
      return {
        id: randomUUID(),
        task: p.task,
        machineId: target.machineId,
        projectId: target.projectId,
        resources: allocateResources(runId, ports[i]!, target.tmpDir, memberSlug(p.task, i)),
        // A member the rule could not place says so on its own row. Moving it
        // is the operator's call, and they cannot make it without the reason.
        note: p.machineId === null ? `not placed by the rule: ${p.reason} — move it or change the task` : null,
      };
    });
    try {
      await client.command({
        type: "run.create",
        run: {
          runId,
          name: o.name,
          goal: o.goal,
          briefTemplate: o.briefTemplate ?? DEFAULT_BRIEF,
          members,
        },
      });
      this.setOverlay({ kind: "run", machine: o.machine, runId, marked: new Set(), busy: null });
      return runId;
    } catch (e: any) { this.notify(e.message, "error"); return null; }
  }

  /**
   * The ports the members of every run this client can see are still using.
   *
   * Two runs whose ids hash close together would otherwise hand the same port
   * to two agents — which is issue #8 happening again, one level up. A member
   * that is merged or withdrawn has given its port back.
   */
  private portsInUse(): Set<number> {
    const ports = new Set<number>();
    for (const key of this.state.order) {
      for (const run of this.state.machines.get(key)?.runs.values() ?? []) {
        for (const m of run.members) if (!isFinalMemberState(m.state)) ports.add(m.resources.port);
      }
    }
    return ports;
  }

  /**
   * How many live members every machine already carries, across every run this
   * client can see. Placement starts from this rather than from zero.
   */
  private membersPerMachine(): Map<string, number> {
    const load = new Map<string, number>();
    for (const key of this.state.order) {
      for (const run of this.state.machines.get(key)?.runs.values() ?? []) {
        for (const m of run.members) if (!isFinalMemberState(m.state)) load.set(m.machineId, (load.get(m.machineId) ?? 0) + 1);
      }
    }
    return load;
  }

  /** Change one member's row. Everything about a run is one of these. */
  async patchMember(machine: string, runId: string, memberId: string, patch: RunMemberPatch): Promise<string | null> {
    return this.threadCommand({ type: "run.member.patch", runId, memberId, patch }, machine);
  }

  /** Move a member to another machine. Refused once its thread exists. */
  async moveMember(machine: string, runId: string, memberId: string, toMachineId: string) {
    const m = this.member(machine, runId, memberId);
    if (!m) return;
    if (m.threadId) { this.notify("this member already has a thread — withdraw it instead of moving it", "error"); return; }
    const run = this.run(machine, runId);
    const to = this.placementMachines(this.runRepository(machine, runId), machineFleet(this.state, machine)).find((x) => x.machineId === toMachineId);
    if (!to || !run) { this.notify("that machine has no checkout of this project", "error"); return; }
    const index = run.members.findIndex((x) => x.id === memberId);
    await this.patchMember(machine, runId, memberId, {
      machineId: to.machineId,
      projectId: to.projectId,
      // The port is the member's and goes with it. The directories are rebuilt,
      // because they are named for the machine they will be used on and `/tmp`
      // is not `/tmp` everywhere.
      resources: allocateResources(runId, m.resources.port, to.tmpDir, memberSlug(m.task, index)),
    });
    this.notify(`${m.task.key} → ${to.name}`, "success");
  }

  /** The pool a run's members work in, from the project of its first member. */
  private runRepository(machine: string, runId: string): string | null {
    const run = this.run(machine, runId);
    for (const m of run?.members ?? []) {
      const key = this.machineKeyOf(m.machineId);
      const p = key && m.projectId ? this.state.machines.get(key)?.projects.get(m.projectId) : null;
      if (p) return projectPool(p);
    }
    return null;
  }

  /**
   * Start every member that has not started. One thread each, in its own
   * worktree, with a brief that names its own resources.
   *
   * Serialised on purpose: fifteen `git worktree add` calls at once on one
   * machine is a lot of disk, and a failure part way through should leave a run
   * the operator can read rather than fifteen half-made threads.
   */
  async dispatchRun(machine: string, runId: string) {
    const run = this.run(machine, runId);
    if (!run) return;
    const todo = run.members.filter((m) => m.state === "planned" && !m.threadId);
    if (todo.length === 0) { this.notify("every member is already dispatched", "error"); return; }
    let done = 0;
    for (const m of todo) {
      this.setRunBusy(machine, runId, `dispatching ${m.task.key} (${done + 1}/${todo.length})…`);
      const err = await this.dispatchMember(machine, runId, m.id);
      if (err) {
        await this.patchMember(machine, runId, m.id, { state: "blocked", note: `dispatch failed: ${err}` });
        this.notify(`${m.task.key}: ${err}`, "error");
      } else done++;
    }
    this.setRunBusy(machine, runId, null);
    this.notify(`dispatched ${done} of ${todo.length}`, done === todo.length ? "success" : "error");
  }

  /** Start one member. Returns the reason it could not, or null. */
  async dispatchMember(machine: string, runId: string, memberId: string): Promise<string | null> {
    const run = this.run(machine, runId);
    const m = run?.members.find((x) => x.id === memberId);
    if (!run || !m) return "no such member";
    if (m.threadId) return null;
    const key = this.machineKeyOf(m.machineId);
    const client = key ? this.clients.get(key) : null;
    if (!client || !m.projectId) return `${this.machineNameOf(m.machineId)} is not connected`;
    const threadId = randomUUID();
    try {
      await client.command({
        type: "thread.create",
        projectId: m.projectId,
        threadId,
        sessionId: randomUUID(),
        title: m.task.title,
        // Said outright, because the client name cannot say it: this connection
        // is the TUI, the one client a person types into, but nobody typed this
        // thread. No parent — a member is grouped under its run row already,
        // and a thread must not be painted in two groups at once.
        origin: { by: "agent" },
        // The thread takes the task's issue, so `thread.openPullRequest` can
        // write `Closes #N` and the sidebar can show which issue it holds.
        ...(m.task.issue ? { issue: m.task.issue } : {}),
      });
      // Write the thread onto the member the moment it exists, before the brief
      // is even composed. A failure after this point leaves a thread and a
      // worktree on that machine, and a run that did not record them is the
      // defect of 2026-09-16 from the other end: work nobody knew was there,
      // found later by `git rev-list`. It also stops a second dispatch making a
      // second worktree for the same task.
      await this.patchMember(machine, runId, memberId, { threadId });
      // Read the thread back rather than waiting for the shell push: the branch
      // the daemon minted goes into the brief, and the brief is the next thing
      // sent. One round trip, and the agent's first message names its branch.
      const snap = await client.rpc("thread.snapshot", { threadId, limit: 1 });
      const brief = renderBrief(run.briefTemplate, {
        runName: run.name,
        goal: run.goal,
        task: m.task,
        machineName: this.machineNameOf(m.machineId),
        branch: snap.thread.branch ?? "",
        base: this.state.machines.get(key!)?.projects.get(m.projectId)?.baseBranch ?? "",
        resources: m.resources,
        position: run.members.indexOf(m) + 1,
        total: run.members.length,
      });
      await client.command({ type: "turn.send", threadId, turnId: randomUUID(), text: brief });
      await this.patchMember(machine, runId, memberId, {
        threadId,
        branch: snap.thread.branch,
        worktreePath: snap.thread.worktreePath,
        brief,
        state: "dispatched",
        dispatchedAt: new Date().toISOString(),
        note: null,
      });
      return null;
    } catch (e: any) {
      return e?.message ?? String(e);
    }
  }

  /**
   * Add tasks to a run in flight.
   *
   * Scope changes in the middle: on the day this came from, one task was
   * cancelled outright and another was added, and the run had to absorb both
   * without being torn down. A new task is placed by the same rule as the
   * others and gets resources nobody else in the run has.
   */
  async addTasks(machine: string, runId: string, tasks: RunTask[]) {
    const run = this.run(machine, runId);
    if (!run) return;
    const machines = this.placementMachines(this.runRepository(machine, runId), machineFleet(this.state, machine));
    if (machines.length === 0) { this.notify("no connected machine in this fleet has a checkout of this project", "error"); return; }
    // Placed against what the machines already carry, so a task added to a run
    // in flight lands where there is room and not on top of the full machine.
    const placed = placeTasks(tasks, machines, this.membersPerMachine());
    // The new members clear every port this run already holds, as well as every
    // other run's — an added task must not take the port of a member at work.
    const taken = this.portsInUse();
    for (const m of run.members) taken.add(m.resources.port);
    const ports = allocatePorts(runId, tasks.length, taken);
    for (let i = 0; i < tasks.length; i++) {
      const index = run.members.length + i;
      const target = machines.find((x) => x.machineId === placed[i]!.machineId) ?? machines[0]!;
      const err = await this.threadCommand({
        type: "run.member.add",
        runId,
        member: {
          id: randomUUID(),
          task: tasks[i]!,
          machineId: target.machineId,
          projectId: target.projectId,
          resources: allocateResources(runId, ports[i]!, target.tmpDir, memberSlug(tasks[i]!, index)),
        },
      }, machine);
      if (err) return;
    }
    this.notify(`added ${tasks.length} task${tasks.length === 1 ? "" : "s"} — press d to dispatch`, "success");
  }

  /**
   * Send the same message to several members at once.
   *
   * The operator of 2026-09-16 sent the same correction to fifteen threads four
   * separate times, each one a hand-written loop over thread ids. This is the
   * single largest manual cost in a run and the cheapest thing to build.
   */
  async sendToRun(machine: string, runId: string, memberIds: string[], text: string) {
    const run = this.run(machine, runId);
    if (!run) return;
    const targets = run.members.filter((m) => memberIds.includes(m.id) && m.threadId);
    if (targets.length === 0) { this.notify("none of those members has a thread yet", "error"); return; }
    let sent = 0;
    const failed: string[] = [];
    for (const m of targets) {
      const key = this.machineKeyOf(m.machineId);
      const client = key ? this.clients.get(key) : null;
      if (!client) { failed.push(m.task.key); continue; }
      try {
        await client.command({ type: "turn.send", threadId: m.threadId!, turnId: randomUUID(), text });
        sent++;
      } catch { failed.push(m.task.key); }
    }
    this.notify(
      failed.length === 0 ? `sent to ${sent} member${sent === 1 ? "" : "s"}` : `sent to ${sent}; ${failed.join(" ")} did not take it`,
      failed.length === 0 ? "success" : "error",
    );
  }

  /**
   * Read each member's pull request, from the machine that holds its branch.
   *
   * This is the one field of a run that does not stream over an existing
   * subscription. Identity and state only: whether a change *may merge*, and in
   * what order, is issue #45 and attaches to `member.review`.
   */
  async refreshPullRequests(machine: string, runId: string) {
    const run = this.run(machine, runId);
    if (!run) return;
    this.setRunBusy(machine, runId, "reading pull requests…");
    const errors: string[] = [];
    for (const m of run.members) {
      if (!m.threadId || !m.branch) continue;
      const key = this.machineKeyOf(m.machineId);
      const client = key ? this.clients.get(key) : null;
      if (!client) continue;
      try {
        const pr = await client.rpc("run.pullRequest", { threadId: m.threadId });
        // The member's thread holds the watch of #94. Two things on that watch
        // say the loop has handed the work to a person, and the member says so
        // in the run panel with the watch's own words.
        //
        // A watch that ended in `blocked` is one. A watch whose round budget is
        // spent is the other (#199): covey goes on reading the pull request but
        // has stopped waking the thread, so nobody is working on it. That used
        // to arrive here as `blocked`, and reading `state` alone now buries the
        // one member covey has stopped asking — which is #199's own shape a
        // level up, covey no longer telling somebody. `spentAt` is the only
        // route the case has to a reader outside that one transcript.
        const watch = threadOnMachineId(this.state, m.machineId, m.threadId)?.watch;
        const why = watch?.state === "blocked" ? watch.reason
          : watch?.spentAt
            ? `Covey sent ${watch.maxRounds} turn${watch.maxRounds === 1 ? "" : "s"} that asked for more work on #${watch.number} and stopped waking the thread. Covey still watches the pull request.`
            : null;
        const blocked = why !== null && !isFinalMemberState(m.state) && m.state !== "withdrawn";
        const state = blocked ? "blocked" : nextStateForPr(m.state, pr);
        const note = blocked && m.state !== "blocked" ? why : undefined;
        if (pr?.url !== m.pullRequest?.url || pr?.state !== m.pullRequest?.state || state !== m.state)
          await this.patchMember(machine, runId, m.id, { pullRequest: pr, state, ...(note !== undefined ? { note } : {}) });
      } catch (e: any) { errors.push(`${m.task.key}: ${e.message}`); }
    }
    this.setRunBusy(machine, runId, null);
    if (errors.length) this.notify(errors[0]!, "error");
  }

  /** Put a line on the run panel while it works. */
  private setRunBusy(machine: string, runId: string, busy: string | null) {
    const ov = this.state.overlay;
    if (ov?.kind === "run" && ov.machine === machine && ov.runId === runId) this.setOverlay({ ...ov, busy });
  }

  /**
   * A member whose thread has started work is working.
   *
   * Only a client sees both the run record and the threads on every machine, so
   * this is where the two meet. It moves a member forward once and never back:
   * a thread that goes idle between turns has not stopped being the member's.
   */
  private noticeRunProgress(ms: MachineState, thread: Thread) {
    const machineId = ms.info?.machineId;
    if (!machineId) return;
    const busy = thread.status === "running" || thread.status === "starting" || thread.latestTurn?.state === "running";
    if (!busy) return;
    for (const key of this.state.order) {
      const holder = this.state.machines.get(key);
      if (!holder || holder.conn !== "connected") continue;
      for (const run of holder.runs.values()) {
        const m = run.members.find((x) => x.threadId === thread.id && x.machineId === machineId);
        if (!m || m.state !== "dispatched") continue;
        const mark = `${run.id}:${m.id}`;
        if (this.advancing.has(mark)) continue;
        this.advancing.add(mark);
        void this.patchMember(key, run.id, m.id, { state: "working" }).finally(() => this.advancing.delete(mark));
      }
    }
  }

  /** Members being moved to `working`, so one thread event is not sent twice. */
  private advancing = new Set<string>();

  shutdown() {
    this.frames.stop();
    this.stopWatchingBuild();
    if (this.noticeTimer) { clearTimeout(this.noticeTimer); this.noticeTimer = null; }
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
    for (const c of this.clients.values()) c.stop();
  }
}

// ---- derived helpers --------------------------------------------------------

/**
 * Where a member stands once its pull request has been read. Tracking only:
 * a member that reached review is in review, and one whose change landed is
 * merged. Whether it *may* merge is issue #45.
 *
 * `blocked` and `withdrawn` are the operator's, so a pull request never
 * overrules them.
 */
export function nextStateForPr(state: RunMemberState, pr: { state: string } | null): RunMemberState {
  if (state === "blocked" || state === "withdrawn" || isFinalMemberState(state)) return state;
  if (!pr) return state;
  if (pr.state === "MERGED") return "merged";
  return state === "dispatched" || state === "working" ? "review" : state;
}

/** True for a machine URL that points at this very machine. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch { return false; }
}

/** How a permission mode reads in a menu: the name first, then what it does. */
export function permissionModeLabel(mode: PermissionMode | null | undefined): string {
  switch (mode) {
    case "default": return "manual";
    case "acceptEdits": return "auto";
    case "bypassPermissions": return "bypass";
    case "plan": return "plan";
    default: return "from Claude settings";
  }
}

/** Threads a user expects to see: no archive, no tombstones of moved threads. */
/** One machine's copy of a pooled project. */
export interface PoolMember { machine: string; projectId: string; project: Project }

/** The row a model is chosen from: the machine it acts on, and what it names. */
export interface ModelTarget { machine: string; fleet: string; projectId?: string; threadId?: string }

/**
 * What each scope of a model choice reaches, for the second screen: how many
 * machines it writes to, and how many narrower choices it takes back.
 */
export function modelScopeFacts(s: AppState, target: ModelTarget): ScopeFacts {
  const m = s.machines.get(target.machine);
  const thread = target.threadId ? m?.threads.get(target.threadId) : undefined;
  const group = target.projectId ? groupOfProject(s, target.machine, target.projectId) : null;
  const pinned = (keys: string[], projects?: Set<string>) => {
    let n = 0;
    for (const k of keys) {
      const ms = s.machines.get(k);
      for (const t of ms?.threads.values() ?? []) if (t.model && (!projects || projects.has(`${k}:${t.projectId}`))) n++;
      if (!projects) for (const p of ms?.projects.values() ?? []) if (p.defaultModel) n++;
    }
    return n;
  };
  const fleet = fleetMachines(s, target.fleet);
  const pool = group?.members ?? [];
  return {
    ...(thread ? { thread: thread.title } : {}),
    ...(group ? { project: group.title } : {}),
    fleet: target.fleet,
    machines: { project: poolMachines(pool), fleet: fleet.length, covey: s.order.length },
    inherits: {
      thread: threadModel(null, target.projectId ? m?.projects.get(target.projectId) : null, m?.info?.settings).from,
      project: threadModel(null, null, m?.info?.settings).from,
    },
    clears: {
      project: pinned([...new Set(pool.map((x) => x.machine))], new Set(pool.map((x) => `${x.machine}:${x.projectId}`))),
      fleet: pinned(fleet),
      covey: pinned(s.order),
    },
  };
}

/**
 * How many machines a pool spans. Not how many rows it holds: a machine may
 * hold a repository twice, as a clone and as a checkout from before projects
 * were clones, and two rows on one machine are still one machine.
 */
export function poolMachines(pool: PoolMember[]): number {
  return new Set(pool.map((x) => x.machine)).size;
}

/** How a machine is named in the sidebar: what it calls itself, else the
 *  name it was saved under, else its key. */
export function machineLabel(s: AppState, key: string): string {
  const m = s.machines.get(key);
  return m?.info?.name ?? m?.saved.name ?? key;
}

/**
 * The fleet a machine is in: what it says, else what it last said, else the
 * default fleet.
 *
 * A machine declares its own fleet, so every client groups it the same way.
 * The cached answer is what holds a machine that is offline in its fleet
 * instead of dropping it into the default one for as long as it is away —
 * which is most of what a reader sees of a machine they are not using.
 */
export function machineFleet(s: AppState, key: string): string {
  const m = s.machines.get(key);
  return fleetOf(m?.info?.settings?.fleet, m?.saved.fleet);
}

/**
 * Every fleet this client can see, the default one first.
 *
 * The default fleet is always in the list, even with no machine in it: it is
 * where a machine lands when nobody says otherwise, and a reader who moved
 * their only machine to `work` must still be able to move it back.
 */
export function fleetsOf(s: AppState): string[] {
  return sortFleets([DEFAULT_FLEET, ...s.order.map((k) => machineFleet(s, k))]);
}

/** The machines of one fleet, in sidebar order. */
export function fleetMachines(s: AppState, fleet: string): string[] {
  return s.order.filter((k) => fleetKey(machineFleet(s, k)) === fleetKey(fleet));
}

/**
 * A repository as the sidebar shows it: one row, however many machines hold
 * it. Projects with the same normalised remote *and* the same base branch are
 * one group — `projectPool` in `@covey/client` holds that rule. A project with
 * no remote is a group of its own, keyed by machine and id, so it never
 * merges with another machine's directory of the same name.
 *
 * Two projects of one repository that work from different branches are two
 * groups. They are different work: a thread in one branches from `main`, a
 * thread in the other from a feature branch, and each opens its pull requests
 * against its own base.
 */
export interface ProjectGroup {
  /**
   * The fold key of the project and of its archived folder: the pool key, or
   * `<machine>:<project id>` for a project with no remote, which is the key a
   * project fold always had. A fleet other than the default scopes it
   * (`fleetScope`), so one repository cloned at work and at home is two rows
   * with two folds — and a reader who has made no second fleet keeps every
   * fold they ever made.
   */
  key: string;
  title: string;
  /** The branch its threads start from, or null for the remote's default. */
  base: string | null;
  /** The fleet every machine of this pool is in. */
  fleet: string;
  members: PoolMember[];
  /**
   * The reader put this project away, so it is painted inside the archived
   * section rather than in the list above it.
   *
   * True only when *every* machine of the pool says so. A row is what its
   * records say, and one machine that was away when the reader pressed `x`
   * has not been told yet; showing the project is the safe direction, because
   * nothing is then hidden by a write that did not land. `archiveProject`
   * reports the machine that refused.
   */
  archived: boolean;
}

/**
 * The projects of every machine, grouped by repository, in title order. The
 * machines within a group keep the sidebar's machine order, so "the first
 * machine of the pool" is a stable choice.
 */
export function projectGroups(s: AppState, fleet?: string): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const key of s.order) {
    const m = s.machines.get(key);
    if (!m) continue;
    // A fleet is a real line and not a heading: two machines pool a
    // repository only when they are in one fleet. The same repository cloned
    // at work and at home is two projects, with their own threads and their
    // own pool, because work must never land on the machine at home.
    const f = machineFleet(s, key);
    if (fleet !== undefined && fleetKey(f) !== fleetKey(fleet)) continue;
    for (const p of m.projects.values()) {
      // The covey chat's project is no project of the reader's: the title row
      // is its way in, and a row for it here would be the chat twice (#247).
      if (isChatProject(p)) continue;
      const gk = fleetScope(f) + (projectPool(p) ?? `${key}:${p.id}`);
      const g = groups.get(gk) ?? { key: gk, title: p.title, base: p.baseBranch ?? null, fleet: f, members: [], archived: true };
      g.members.push({ machine: key, projectId: p.id, project: p });
      g.archived &&= !!p.archivedAt;
      groups.set(gk, g);
    }
  }
  // Two groups of one repository carry one title, so the base breaks the tie
  // and the order of the sidebar is the same on every rebuild. The group on
  // the remote's default branch sorts first.
  return [...groups.values()].sort((a, b) => a.title.localeCompare(b.title) || (a.base ?? "").localeCompare(b.base ?? ""));
}

/** The group a project on a machine belongs to, or null when it is not there. */
export function groupOfProject(s: AppState, machine: string, projectId: string): ProjectGroup | null {
  const p = s.machines.get(machine)?.projects.get(projectId);
  if (!p) return null;
  const pool = projectPool(p);
  const base = p.baseBranch ?? null;
  const fleet = machineFleet(s, machine);
  if (!pool) return { key: `${fleetScope(fleet)}${machine}:${projectId}`, title: p.title, base, fleet, members: [{ machine, projectId, project: p }], archived: !!p.archivedAt };
  const members: PoolMember[] = [];
  for (const key of s.order) {
    if (fleetKey(machineFleet(s, key)) !== fleetKey(fleet)) continue;
    for (const q of s.machines.get(key)?.projects.values() ?? []) if (projectPool(q) === pool) members.push({ machine: key, projectId: q.id, project: q });
  }
  return { key: fleetScope(fleet) + pool, title: members[0]!.project.title, base, fleet, members, archived: members.every((x) => !!x.project.archivedAt) };
}

/** Add `value` to the list at `key`, making the list on the first add. */
function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

/**
 * The threads of a machine a reader may see: not archived, not a tombstone, and
 * not hidden unless they asked.
 *
 * The hiding is here rather than in `sidebarRows` because everything flows from
 * this one list — the project row's count, the tree under it, and the tally in
 * the summary pane. A count that included a row nobody can see would be the
 * same confusion the hiding exists to remove.
 */
export function liveThreads(m: MachineState, projectId?: string, showHidden = false): Thread[] {
  return [...m.threads.values()].filter((t) => !t.archivedAt && !t.movedTo && !threadIsHidden(t, showHidden) && (projectId === undefined || t.projectId === projectId));
}

/**
 * The projects of a machine that the reader sees as rows (#323). The covey
 * chat's own project is never a row (`isChatProject`), so a card or a count
 * that reads a machine leaves it out too.
 */
export function machineProjects(m: MachineState): Project[] {
  return [...m.projects.values()].filter((p) => !isChatProject(p));
}

/** The live threads of a machine's projects, without the covey chat's thread. */
export function machineThreads(m: MachineState, showHidden = false): Thread[] {
  return liveThreads(m, undefined, showHidden).filter((t) => !isChatProject(m.projects.get(t.projectId)));
}

/** Pinned first, then most recently spoken to — the sidebar's order. */
export function byRecency(a: Thread, b: Thread): number {
  return (b.pinnedAt ? 1 : 0) - (a.pinnedAt ? 1 : 0) || (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt);
}

export interface ThreadTally {
  total: number;
  running: number;
  /** Blocked on an approval or a question — the count that wants your attention. */
  waiting: number;
  idle: number;
  queued: number;
  /** Summed over the threads' latest turns, so it reads as "work in flight". */
  additions: number;
  deletions: number;
  files: number;
}

/**
 * What a set of threads adds up to, for the project and machine summaries.
 * A pending approval outranks the session status, the same way the sidebar dot
 * does: a thread that is technically "running" but parked on a question is
 * waiting on *you*.
 */
export function tallyThreads(threads: Iterable<Thread>): ThreadTally {
  const t: ThreadTally = { total: 0, running: 0, waiting: 0, idle: 0, queued: 0, additions: 0, deletions: 0, files: 0 };
  for (const th of threads) {
    t.total++;
    const shown = threadShownStatus(th);
    if (shown === "waiting") t.waiting++;
    else if (shown === "running" || shown === "starting") t.running++;
    else t.idle++;
    t.queued += th.queuedTurns;
    const d = th.latestTurn?.diff;
    if (d && !d.unavailable) { t.additions += d.additions; t.deletions += d.deletions; t.files += d.files.length; }
  }
  return t;
}

export interface SidebarRow {
  key: string;
  /**
   * `fleet` heads a group of machines and everything they hold, and is painted
   * only when the reader has more than one; `project` heads a repository,
   * pooled across every machine of one fleet that has it; `archivedProjects`
   * heads the projects of a fleet the reader has put away, below the rest of
   * its work; `machines` heads the machines of a fleet, at the foot of it;
   * `machine` is one row of that section. The rest sit under a project.
   */
  kind: "chat" | "fleet" | "project" | "thread" | "empty" | "archived" | "archivedProjects" | "run" | "member" | "machines" | "machine";
  /**
   * The machine a row acts on. For a project row, the first machine of its
   * pool; a thread, run or member names the machine it lives on. Empty on the
   * `machines` header, which is nobody's.
   */
  machine: string;
  projectId?: string;
  thread?: Thread;
  project?: Project;
  /** Set on a project row: every machine of this fleet that holds this repository. */
  pool?: PoolMember[];
  /** Set on a `fleet` row, and on the `machines` row of each fleet. */
  fleet?: string;
  /** The project group a row belongs to (`ProjectGroup.key`): the fold key
   *  of the project, and of its archived folder. */
  groupKey?: string;
  /**
   * Set on a thread row when its project spans more than one machine, so the
   * row can say which one the thread is on.
   */
  tag?: string;
  /** Set on the archived folder and on every thread row inside it, and on a
   *  project row painted inside the archived-projects section. */
  archived?: boolean;
  /** How many threads the archived folder holds; on a project row, its
   *  threads and the run tasks that are not threads yet, over the pool; on a
   *  fleet row, its live projects; on the archived-projects row, the projects
   *  inside it; on the `empty` row, how many are archived, which is what tells
   *  "nothing here" from "nothing to work in". */
  count?: number;
  /** Set on a fleet row: how many machines are in it. */
  machineCount?: number;
  /** Set on a project row: something in it is working, or waits on a person. */
  busy?: boolean;
  waiting?: boolean;
  /**
   * Set on a fleet row and on a project row once a connected machine holds its
   * chat. Not `thread`: the cursor on these rows shows the summary, and only
   * enter or a click opens the chat.
   */
  chat?: { machine: string; thread: Thread };
  /** Set on a run row and on every member row inside it. */
  run?: Run;
  member?: RunMember;
  /** Set on a thread a program started, not a person (`Thread.origin.by`). */
  agent?: boolean;
  /** Set on a thread row that has threads of its own under it. */
  group?: boolean;
  /** How many of a furled group's children are not painted. */
  hidden?: number;
  depth: number;
}

/** The key of the covey chat's row. One row, whatever the fleet. */
export const CHAT_ROW_KEY = "chat";

/** Whether a conversation of this machine opens: the machine answers, or another one holds its copy. */
function readable(m: MachineState): boolean { return m.conn === "connected" || !!m.copy; }

/**
 * The covey title row (#247): the sidebar's header, and the way into the
 * covey chat. It is a row so the cursor and a click can land on it like any
 * other; it is painted in the header and not in the list, so it never scrolls
 * away.
 *
 * The chat reaches every fleet. When two fleets each hold one, the row opens
 * the one in the fleet of this client's own machine. `machine` and `thread` are set once a machine of that fleet holds the
 * chat, so the row can preview it and paint its status as a thread row does;
 * before that, enter asks a machine to make it.
 */
export function chatRow(s: AppState): SidebarRow {
  const fleet = s.order[0] ? machineFleet(s, s.order[0]) : DEFAULT_FLEET;
  // The reader's own fleet first, and in a fleet a machine that answers before a copy of one that does not.
  const near = (key: string) => (fleetKey(machineFleet(s, key)) === fleetKey(fleet) ? 0 : 2) + (s.machines.get(key)?.conn === "connected" ? 0 : 1);
  for (const key of [...s.order].sort((a, b) => near(a) - near(b))) {
    const m = s.machines.get(key);
    if (!m || !readable(m)) continue;
    const p = chatProjectOf(m.projects.values(), { level: "covey", fleet }, key);
    const thread = p ? chatThreadOf(m.threads.values(), p.id) : null;
    if (thread) return { key: CHAT_ROW_KEY, kind: "chat", machine: key, thread, fleet, depth: 0 };
  }
  return { key: CHAT_ROW_KEY, kind: "chat", machine: "", fleet, depth: 0 };
}

/** What the chat of a row is about, or null for a row that has no chat. */
export function rowChatScope(row: SidebarRow): ChatScope | null {
  const fleet = row.fleet ?? DEFAULT_FLEET;
  if (row.kind === "chat") return { level: "covey", fleet };
  if (row.kind === "fleet") return { level: "fleet", fleet };
  if (row.kind !== "project" || row.archived || !row.pool) return null;
  return { level: "project", fleet, title: row.project!.title, members: row.pool.map((x) => ({ key: x.machine, projectId: x.projectId })) };
}

/**
 * The live thread of every fleet chat and project chat, by machine and by the
 * project it is about. One pass for the whole sidebar, because a rebuild
 * runs on every frame a daemon sends.
 */
export function scopedChats(s: AppState): (machine: string, projectId?: string) => { machine: string; thread: Thread } | undefined {
  const found = new Map<string, { machine: string; thread: Thread }>();
  for (const [key, m] of s.machines) {
    if (!readable(m)) continue;
    for (const p of m.projects.values()) {
      const level = chatLevel(p);
      if (level !== "fleet" && level !== "project") continue;
      const thread = chatThreadOf(m.threads.values(), p.id);
      if (thread) found.set(`${key}\n${p.chatOf ?? ""}`, { machine: key, thread });
    }
  }
  return (machine, projectId) => found.get(`${machine}\n${projectId ?? ""}`);
}

/** The machines, as `chatTarget` in `@covey/client` reads them: every one, or those of `fleet`. */
export function chatMachines(s: AppState, fleet?: string) {
  return (fleet === undefined ? s.order : fleetMachines(s, fleet)).map((key) => {
    const m = s.machines.get(key)!;
    return { key, connected: m.conn === "connected", fleet: machineFleet(s, key), projects: m.projects.values() };
  });
}

/** `expanded` key for a project's archived folder. Furled unless toggled. */
/** The fold key of a project group's archived folder. */
export function archiveKey(group: string): string { return `${group}:archived`; }

/**
 * The fold key of a fleet's archived-projects section. Furled unless the
 * reader opens it: the section exists to take rows off the screen.
 *
 * The default fleet scopes no key, for the reason `machinesKey` does not: a
 * fold lives in the client's config, and a key that changed the first time
 * covey learned a second fleet would unfurl what the reader had furled.
 */
export function projectsArchiveKey(fleet: string): string {
  return isDefaultFleet(fleet) ? PROJECTS_ARCHIVE_KEY : `${PROJECTS_ARCHIVE_KEY}:${fleetKey(fleet)}`;
}

/** The fold key of the archived-projects section of the default fleet. */
export const PROJECTS_ARCHIVE_KEY = "projects:archived";

/** `expanded` key for a run's members. Open unless furled. */
export function runKey(machine: string, runId: string): string { return `${machine}:run:${runId}`; }

/**
 * `expanded` key for the threads one thread started. Open unless furled, like
 * every fold but the archives; furled, fifteen dispatched threads are one row.
 *
 * It is the same mechanism a project and an archive folder use, so a group the
 * user furled is still furled after a restart (`TuiConfig.prefs.expanded`).
 */
export function threadGroupKey(machine: string, threadId: string): string { return `${machine}:thread:${threadId}`; }

/**
 * True when a thread has stopped needing to work and started needing a person:
 * it failed, or it is blocked on an approval or an answer.
 *
 * This is the attention rule of #49. An agent's thread is quiet while it works,
 * so a furled group hides it — but never these. Nobody else is watching a
 * thread that failed, and a run in a strict permission mode deadlocks in
 * silence if the thread asking for the approval is the one that is hidden.
 */
export function needsPerson(t: Thread): boolean {
  return threadNeedsPerson(t);
}

/**
 * The same rule, one level up: a member a furled run must paint anyway.
 *
 * A member is `blocked` when the operator or the tracker said so, and its
 * thread needs a person under `needsPerson`. Without this, furling a run in a
 * strict permission mode buries the approval that the whole run is waiting on —
 * the deadlock #69 already refused to allow inside a thread group.
 */
export function memberNeedsPerson(s: AppState, m: RunMember): boolean {
  if (m.state === "blocked") return true;
  if (!m.threadId) return false;
  const t = threadOnMachineId(s, m.machineId, m.threadId);
  return !!t && needsPerson(t);
}

/**
 * A run a furled thread group must paint anyway: one of its members needs a
 * person. The rule `needsPerson` states for a thread, read through the run
 * that holds it — a run furled inside a group would otherwise bury the
 * approval that the whole run waits on, two folds deep instead of one.
 */
export function runNeedsPerson(s: AppState, run: Run): boolean {
  return run.members.some((x) => memberNeedsPerson(s, x));
}

/**
 * A run with work in flight. `working` is a member whose thread is running;
 * `dispatched` is one whose thread was made and has not answered yet.
 *
 * The project row reads this beside the status of its threads. Most of the
 * time the two say the same thing, because a working member has a thread in
 * the project and that thread is running — but a member dispatched to a
 * machine this client has not heard from has no thread here to read, and a
 * fold that says nothing about it looks exactly like a fold over nothing.
 */
export function runIsBusy(run: Run): boolean {
  return run.members.some((x) => x.state === "working" || x.state === "dispatched");
}

/** The runs of one project on one machine, in the order the sidebar paints
 *  them. One pass for the three questions the project row asks. */
export function projectRuns(m: MachineState, projectId: string): Run[] {
  return [...m.runs.values()]
    .filter((r) => runProject(m, r) === projectId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * The tasks of a project's runs that are not threads yet.
 *
 * The number on a project row means the work inside it, and it has always
 * been the count of its threads because threads were all there was. A run
 * spends most of its life planned rather than dispatched, and a planned task
 * has no thread — so a project holding one thread and three runs of five read
 * "1", and a furled row hid fifteen pieces of work behind that number.
 *
 * A dispatched task is already a thread in this project and is already
 * counted; a task that merged or was withdrawn is over. Neither is counted
 * again here.
 */
export function pendingTasks(m: MachineState, projectId: string): number {
  let n = 0;
  for (const run of projectRuns(m, projectId)) {
    for (const x of run.members) if (!x.threadId && !isFinalMemberState(x.state)) n++;
  }
  return n;
}

/**
 * The project a run belongs to, or null when no single project can be named.
 *
 * A run's members carry a project each, and a project id only means anything
 * on the machine that holds the project. So a run is a project's when every
 * placed member works in that one project, on the machine holding the run.
 * Two projects, or a member dispatched to another machine, and the run has no
 * home: the caller keeps it under the machine rather than filing it somewhere
 * it does not work.
 *
 * A run with nothing placed yet has no member to read a project off, and that
 * is most of a run's life — it is planned, named and looked at long before it
 * is dispatched. The thread that asked for it answers instead, so a run does
 * not spend its planning under the machine and then jump into a furled group
 * at the moment work starts.
 */
export function runProject(m: MachineState, run: Run): string | null {
  const mine = m.info?.machineId;
  if (!mine) return null;
  let found: string | null = null;
  for (const x of run.members) {
    if (!x.projectId) continue;
    if (x.machineId !== mine) return null;
    if (found && found !== x.projectId) return null;
    found = x.projectId;
  }
  if (!found && run.parentThreadId) {
    const t = m.threads.get(run.parentThreadId);
    if (t && !t.archivedAt && !t.movedTo) found = t.projectId;
  }
  return found && m.projects.has(found) ? found : null;
}

/** A thread by machine *id* — a run's members name machines, not client keys. */
function threadOnMachineId(s: AppState, machineId: string, threadId: string): Thread | null {
  for (const k of s.order) {
    const ms = s.machines.get(k);
    if (ms?.info?.machineId === machineId) return ms.threads.get(threadId) ?? null;
  }
  return null;
}

/** The chat a fleet row or a project row opens: the first one held, in the order of its machines. */
function headChat(s: AppState, held: ({ machine: string; thread: Thread } | undefined)[]): Pick<SidebarRow, "chat"> {
  const chat = held.find((x) => x && s.machines.get(x.machine)?.conn === "connected") ?? held.find((x) => x !== undefined);
  return chat ? { chat } : {};
}

/** What a project's chat adds to the dot of its row. The chat is no thread of the project, so the count leaves it out. */
function chatState(t?: Thread): { busy: boolean; waiting: boolean } {
  return { busy: !!t && threadIsBusy(t), waiting: !!t && threadShownStatus(t) === "waiting" };
}

export function sidebarRows(s: AppState): SidebarRow[] {
  const rows: SidebarRow[] = [];
  // The threads a run already speaks for, as `<machine key>:<thread id>`.
  //
  // A run's member row *is* that thread: clicking it opens the conversation.
  // Painting the thread again under its project put the same work on screen
  // twice — once as a task under the run, once as a `◇` row sorted into the
  // project by recency — and the project copy belonged to no group, so there
  // was nothing to furl it into. A member's thread lives under its run and
  // nowhere else, which is what `docs/DESIGN.md` has always said it did.
  //
  // Read from the runs this client actually holds, so the claim can only hide
  // a thread that something else is really painting: a run whose machine has
  // not answered yet claims nothing, and its threads stay in their projects.
  const keyOfMachineId = new Map<string, string>();
  for (const k of s.order) { const id = s.machines.get(k)?.info?.machineId; if (id) keyOfMachineId.set(id, k); }
  const inRun = new Set<string>();
  for (const k of s.order) {
    for (const run of s.machines.get(k)?.runs.values() ?? []) {
      for (const mem of run.members) {
        const mk = keyOfMachineId.get(mem.machineId);
        if (mem.threadId && mk) inRun.add(`${mk}:${mem.threadId}`);
      }
    }
  }
  const pushRun = (machine: string, run: Run, depth: number, projectId?: string, groupKey?: string) => {
    const open = s.expanded[runKey(machine, run.id)] ?? true;
    // Furled, a run holds its members the way a thread group holds its
    // children — and lets through the ones that need a person.
    const shown = open ? run.members : run.members.filter((x) => memberNeedsPerson(s, x));
    const at = { ...(projectId ? { projectId } : {}), ...(groupKey ? { groupKey } : {}) };
    // No `hidden` count: a run row's meta already says how many members it
    // has, which is what that count exists to tell a thread row.
    rows.push({ key: `r:${machine}:${run.id}`, kind: "run", machine, ...at, run, depth });
    for (const member of shown) {
      rows.push({ key: `rm:${machine}:${run.id}:${member.id}`, kind: "member", machine, ...at, run, member, depth: depth + 1 });
    }
  };
  // Where each run sits: `<machine>:<project id>` for a run whose project can
  // be named, and nothing for one that cannot. A run is not free-floating
  // machinery: its members work in one project, and the operator reads the
  // tree by project. So a run goes inside the project its members work in, and
  // under the thread that asked for it when there is one.
  //
  // A run whose project cannot be named — no members placed yet, members in
  // two projects, members dispatched to another machine — sits above the
  // projects. Being one level too high is a run the operator can still find;
  // being filed under a project it does not work in is a lie.
  const runsOf = new Map<string, { machine: string; run: Run }[]>();
  const homeless: { machine: string; run: Run }[] = [];
  for (const key of s.order) {
    const m = s.machines.get(key)!;
    for (const run of [...m.runs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const p = runProject(m, run);
      if (!p) { homeless.push({ machine: key, run }); continue; }
      append(runsOf, `${key}:${p}`, { machine: key, run });
    }
  }
  // The fleets, in the order `fleetsOf` gives: the default one first, then the
  // rest by name. A fleet with no machine in it is not painted — there is
  // nothing under it and nothing to press — except when that is all there is,
  // because a client with no machine still needs a home for the row that says
  // so.
  const all = fleetsOf(s).filter((f) => fleetMachines(s, f).length > 0);
  const fleets = all.length ? all : [DEFAULT_FLEET];
  const chatAt = scopedChats(s);
  // One fleet is the shape covey has always had, and it keeps it: no fleet
  // row, and every row at the depth it was at. A reader who never makes a
  // second fleet never pays a column of indent for the word.
  const headed = fleets.length > 1;
  const base = headed ? 1 : 0;
  for (const fleet of fleets) {
    const keys = fleetMachines(s, fleet);
    const groups = projectGroups(s, fleet);
    // The projects the reader works in, and the ones they put away. An
    // archived project is painted inside a fold at the foot of the fleet, so
    // every count above it — the fleet row's, the sidebar header's — counts
    // the list a reader actually reads.
    const live = groups.filter((g) => !g.archived);
    const away = groups.filter((g) => g.archived);
    if (headed) {
      // What a furled fleet owes the reader is what a furled project owes:
      // that something inside is working, that something waits on a person,
      // and how much there is. The threads are walked once for that here
      // rather than inside the fold, because the fold is exactly when the
      // walk below does not run.
      let fbusy = false, fwaiting = false;
      for (const k of keys) {
        const m = s.machines.get(k)!;
        for (const run of m.runs.values()) { fbusy ||= runIsBusy(run); fwaiting ||= runNeedsPerson(s, run); }
        for (const t of liveThreads(m, undefined, s.showHidden)) {
          fbusy ||= t.status === "running" || t.status === "starting" || threadShownStatus(t) === "running";
          fwaiting ||= threadShownStatus(t) === "waiting";
        }
      }
      rows.push({ key: `f:${fleetKey(fleet)}`, kind: "fleet", machine: "", fleet, busy: fbusy, waiting: fwaiting, count: live.length, machineCount: keys.length, depth: 0, ...headChat(s, keys.map((k) => chatAt(k))) });
      if (!(s.expanded[fleetRowKey(fleet)] ?? true)) continue;
    }
    const inFleet = new Set(keys);
    for (const { machine, run } of homeless) if (inFleet.has(machine)) pushRun(machine, run, base);
    const connected = keys.find((k) => s.machines.get(k)?.conn === "connected");
    // Nothing to work in is nothing to work in: a fleet whose every project is
    // archived says what to press, and the archived section still sits below.
    if (live.length === 0 && connected) rows.push({ key: `e:${fleetKey(fleet)}`, kind: "empty", machine: connected, fleet, count: away.length, depth: base });
    /**
     * One project and everything under it: its threads, the runs of each, and
     * its own archived folder. `depth` is where the project row sits, because
     * the archived section puts a level above the projects inside it, the way
     * a fleet row does above every project of a fleet.
     *
     * `inArchive` is a project the reader put away, and that row is a leaf:
     * the walk below it is made for the dot and the count alone.
     */
    const pushProject = (g: ProjectGroup, depth: number, inArchive: boolean) => {
      const first = g.members[0]!;
      const pooled = poolMachines(g.members) > 1;
      rows.push({ key: `p:${g.key}`, kind: "project", machine: first.machine, projectId: first.projectId, project: first.project, pool: g.members, groupKey: g.key, fleet, depth, ...(inArchive ? { archived: true } : {}), ...headChat(s, g.members.map((x) => chatAt(x.machine, x.projectId))) });
      // Every machine's threads of this repository, in one list by recency. A
      // thread's row keeps the machine it lives on; the tag says which when the
      // pool has more than one. The row's dot and count are summed here, once
      // per rebuild, over the same walk that finds the threads.
      const tagOf = (machine: string) => pooled ? machineLabel(s, machine) : undefined;
      const owned: { machine: string; projectId: string; t: Thread }[] = [];
      let { busy, waiting } = chatState(rows[rows.length - 1]!.chat?.thread), count = 0;
      for (const x of g.members) {
        const m = s.machines.get(x.machine)!;
        const runs = (runsOf.get(`${x.machine}:${x.projectId}`) ?? []).map((r) => r.run);
        busy ||= runs.some(runIsBusy);
        waiting ||= runs.some((r) => runNeedsPerson(s, r));
        for (const run of runs) for (const mem of run.members) if (!mem.threadId && !isFinalMemberState(mem.state)) count++;
        for (const t of liveThreads(m, x.projectId, s.showHidden)) {
          count++;
          busy ||= t.status === "running" || t.status === "starting" || threadShownStatus(t) === "running";
          waiting ||= threadShownStatus(t) === "waiting";
          if (!inRun.has(`${x.machine}:${t.id}`)) owned.push({ machine: x.machine, projectId: x.projectId, t });
        }
      }
      Object.assign(rows[rows.length - 1]!, { busy, waiting, count });
      // A project inside the archive is one row and nothing else: no threads,
      // no runs, no archived folder and no fold of its own. The archive is a
      // list of the projects the reader put away, and a reader who put twenty
      // away wants the twenty names rather than a tree of each. What the row
      // still carries is the dot and the count, which is the whole of what a
      // fold may not hide — and the way back in is to work there, because `n`
      // and a move both bring the project out first.
      if (inArchive) return;
      if (!(s.expanded[g.key] ?? true)) return;
      owned.sort((a, b) => byRecency(a.t, b.t));
      const threads = owned.map((o) => o.t);
      // One map serves both "is this thread here?" and "where does it live?".
      const placeOf = new Map(owned.map((o) => [o.t.id, o]));
      // A thread a program started sits under the thread that started it.
      // `origin.parentThreadId` is the only record of that (#49); a parent that
      // is not in this list — archived, deleted, or on another machine — leaves
      // the child a top-level row, because a thread must never be lost behind a
      // link that leads nowhere.
      const parentOf = (t: Thread) => {
        const id = t.origin?.parentThreadId;
        return id && id !== t.id && placeOf.has(id) ? id : null;
      };
      const kids = new Map<string, Thread[]>();
      for (const t of threads) {
        const parent = parentOf(t);
        if (parent) append(kids, parent, t);
      }
      // Which threads are top-level rows. A thread whose parent is here belongs
      // under it — but two threads naming each other have no parent outside the
      // pair, so neither would ever be a root and both would vanish. Claiming
      // from the roots first says which threads a root can reach; whatever is
      // left is a cycle, and its first thread becomes a root of its own.
      //
      // This is settled before anything paints, because a furled group paints
      // none of its children, and "not painted" must not be mistaken for
      // "nobody owns it".
      const claimed = new Set<string>();
      const claim = (t: Thread) => {
        if (claimed.has(t.id)) return;
        claimed.add(t.id);
        for (const c of kids.get(t.id) ?? []) claim(c);
      };
      const roots: Thread[] = [];
      for (const t of threads) if (!parentOf(t)) { roots.push(t); claim(t); }
      for (const t of threads) if (!claimed.has(t.id)) { roots.push(t); claim(t); }

      // The runs of this project, from every machine in the pool, split the way
      // its threads are: a run whose parent thread has a row here sits under
      // it, and the rest sit under the project. `placeOf` already leaves out
      // the threads the runs themselves claim, so a run can never be filed
      // under one of its own members.
      const ownRuns = new Map<string, { machine: string; run: Run }[]>();
      const projectRunRows: { machine: string; run: Run }[] = [];
      for (const x of g.members) {
        for (const r of runsOf.get(`${x.machine}:${x.projectId}`) ?? []) {
          const parent = r.run.parentThreadId;
          if (parent && placeOf.has(parent)) append(ownRuns, parent, r);
          else projectRunRows.push(r);
        }
      }

      // A fold must never bury the thing that needs a person. `needsPerson`
      // says it of one thread; this says it of everything a thread is holding,
      // because a group hides its children whole. A thread that is quietly
      // working, with a blocked run under it or a failed thread under that,
      // would otherwise stay inside its own parent's fold and take the
      // approval with it — the deadlock of #69, one level further out, and
      // invisible rather than merely furled.
      //
      // Each level filters by the same rule, so letting a thread through also
      // lets through the path below it to whatever raised the need.
      const wants = new Map<string, boolean>();
      const wantsPerson = (t: Thread, seen: Set<string> = new Set()): boolean => {
        const memo = wants.get(t.id);
        if (memo !== undefined) return memo;
        // A cycle answers for itself: whatever is in it is reached by the
        // walk that is already running.
        if (seen.has(t.id)) return false;
        seen.add(t.id);
        const v = needsPerson(t)
          || (ownRuns.get(t.id) ?? []).some((r) => runNeedsPerson(s, r.run))
          || (kids.get(t.id) ?? []).some((c) => wantsPerson(c, seen));
        wants.set(t.id, v);
        return v;
      };

      const painted = new Set<string>();
      const pushThread = (t: Thread, depth: number) => {
        // A cycle reached through an unfurled group would otherwise paint for
        // ever. Whichever thread the walk reaches first keeps the row.
        if (painted.has(t.id)) return;
        painted.add(t.id);
        const at = placeOf.get(t.id)!;
        // What this thread holds: the runs it asked for, then the threads it
        // started. A run first, because it is the larger piece of work and it
        // names itself; the loose children follow it.
        const mine = ownRuns.get(t.id) ?? [];
        const children = kids.get(t.id) ?? [];
        const held = mine.length + children.length;
        const open = held > 0 && (s.expanded[threadGroupKey(at.machine, t.id)] ?? true);
        // Furled hides the children that are working. It never hides one that
        // has failed, is blocked on a person, or is holding something that is
        // — see `wantsPerson` and `runNeedsPerson`.
        const shownRuns = open ? mine : mine.filter((r) => runNeedsPerson(s, r.run));
        const shown = open ? children : children.filter((c) => wantsPerson(c));
        const tag = tagOf(at.machine);
        rows.push({
          key: `t:${at.machine}:${t.id}`, kind: "thread", machine: at.machine, projectId: at.projectId, thread: t, depth, groupKey: g.key,
          ...(tag ? { tag } : {}),
          ...(t.origin?.by === "agent" ? { agent: true } : {}),
          ...(held > 0 ? { group: true, hidden: held - shownRuns.length - shown.length } : {}),
        });
        for (const r of shownRuns) pushRun(r.machine, r.run, depth + 1, at.projectId, g.key);
        for (const c of shown) pushThread(c, depth + 1);
      };
      // A run above the threads, for the reason it always was: a run is why the
      // work under it exists, and it is what the operator watches.
      for (const r of projectRunRows) pushRun(r.machine, r.run, depth + 1, g.members.find((x) => x.machine === r.machine)?.projectId, g.key);
      for (const t of roots) pushThread(t, depth + 1);
      // The project's own archived folder, below its live threads and inside
      // its fold: the old threads of this project on every machine, most
      // recently archived first. Moved threads are tombstones, not archive —
      // they stay hidden.
      const archived: { machine: string; projectId: string; t: Thread }[] = [];
      for (const x of g.members) {
        const m = s.machines.get(x.machine)!;
        for (const t of m.threads.values()) if (t.projectId === x.projectId && t.archivedAt && !t.movedTo) archived.push({ machine: x.machine, projectId: x.projectId, t });
      }
      if (archived.length === 0) return;
      archived.sort((a, b) => b.t.archivedAt!.localeCompare(a.t.archivedAt!));
      const ak = archiveKey(g.key);
      rows.push({ key: `a:${ak}`, kind: "archived", machine: first.machine, projectId: first.projectId, groupKey: g.key, archived: true, count: archived.length, depth: depth + 1 });
      if (!(s.expanded[ak] ?? false)) return;
      for (const x of archived) {
        const tag = tagOf(x.machine);
        rows.push({ key: `t:${x.machine}:${x.t.id}`, kind: "thread", machine: x.machine, projectId: x.projectId, groupKey: g.key, thread: x.t, archived: true, depth: depth + 2, ...(tag ? { tag } : {}) });
      }
    };
    for (const g of live) pushProject(g, base, false);
    // The projects the reader put away, in one fold at the foot of the fleet's
    // work. It is painted only when there is something in it, so a reader who
    // never archives a project never sees the row.
    //
    // A fold may not hide that something inside it is working or waiting on a
    // person — the rule the fleet row and the project row both keep — because
    // archiving a project stops nothing. The dot is the whole reason a reader
    // may archive a project with a turn still running in it.
    if (away.length > 0) {
      let abusy = false, awaiting = false;
      for (const g of away) {
        for (const x of g.members) {
          const m = s.machines.get(x.machine)!;
          for (const r of runsOf.get(`${x.machine}:${x.projectId}`) ?? []) { abusy ||= runIsBusy(r.run); awaiting ||= runNeedsPerson(s, r.run); }
          for (const t of liveThreads(m, x.projectId, s.showHidden)) {
            abusy ||= t.status === "running" || t.status === "starting" || threadShownStatus(t) === "running";
            awaiting ||= threadShownStatus(t) === "waiting";
          }
        }
      }
      rows.push({ key: `ap:${fleetKey(fleet)}`, kind: "archivedProjects", machine: "", fleet, busy: abusy, waiting: awaiting, count: away.length, depth: base });
      if (s.expanded[projectsArchiveKey(fleet)] ?? false) for (const g of away) pushProject(g, base + 1, true);
    }
    // The machines of this fleet, below its work.
    rows.push({ key: `machines:${fleetKey(fleet)}`, kind: "machines", machine: "", fleet, count: keys.length, depth: base });
    if (s.expanded[machinesKey(fleet)] ?? true) {
      for (const key of keys) rows.push({ key: `m:${key}`, kind: "machine", machine: key, fleet, depth: base + 1 });
    }
  }
  return rows;
}

/**
 * The fold key of a fleet's machines section.
 *
 * The default fleet keeps the bare key the section always had, so a reader who
 * opened the machines once has it open still. A second fleet gets its own,
 * because each fleet paints its own section.
 */
export function machinesKey(fleet: string): string {
  return isDefaultFleet(fleet) ? MACHINES_KEY : `${MACHINES_KEY}:${fleetKey(fleet)}`;
}

/** The fold key of a fleet row. Open unless the reader furled it. */
export function fleetRowKey(fleet: string): string { return `fleet:${fleetKey(fleet)}`; }

/** The fold key of the machines section of the default fleet. */
export const MACHINES_KEY = "machines";

/**
 * True for a row of the machines area: a machines header of any fleet, or one
 * machine inside it.
 *
 * It lives here, beside the keys it reads, because it is a *test on a key* and
 * the keys are minted in this file. App's cursor guard asked the same question
 * with its own two string tests, and the per-fleet header key slipped past
 * both of them: `machines:covey` is neither `machines` nor a `m:` prefix, so
 * the cursor could seat itself on the header after all.
 */
export function isMachinesRowKey(key: string): boolean {
  return key === MACHINES_KEY || key.startsWith(`${MACHINES_KEY}:`) || key.startsWith("m:");
}

// ---------------------------------------------------------------------------
// Usage windows and totals
// ---------------------------------------------------------------------------

/**
 * The periods the usage overlay offers. A day starts at the reader's own
 * midnight, so "today" means the day they are looking at, and "last 7 days"
 * covers today and the six days before it.
 */
export const USAGE_WINDOWS: { id: string; label: string; days: number | null }[] = [
  { id: "today", label: "Today", days: 1 },
  { id: "7d", label: "Last 7 days", days: 7 },
  { id: "30d", label: "Last 30 days", days: 30 },
  { id: "all", label: "All time", days: null },
];

/** The window as absolute instants. `null` means no bound. */
export function usageWindow(index: number, now = new Date()): { since: string | null; until: string | null } {
  const w = USAGE_WINDOWS[index] ?? USAGE_WINDOWS[0]!;
  if (w.days === null) return { since: null, until: null };
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (w.days - 1));
  return { since: start.toISOString(), until: null };
}

/** Add machine answers into one figure. */
export function sumUsage(totals: UsageTotals[]): UsageTotals {
  const z: UsageTotals = { turns: 0, inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUsd: 0 };
  for (const t of totals) {
    z.turns += t.turns;
    z.inputTokens += t.inputTokens;
    z.outputTokens += t.outputTokens;
    z.cacheCreationInputTokens += t.cacheCreationInputTokens;
    z.cacheReadInputTokens += t.cacheReadInputTokens;
    z.estimatedCostUsd += t.estimatedCostUsd;
  }
  return z;
}

/**
 * The rows the usage overlay paints: every machine's groups in one list,
 * biggest first, each tagged with the machine it came from. Grouping by
 * machine gives one row per machine, so the tag is dropped there.
 */
export function usageRows(reports: UsageReport[], groupBy: UsageGroupBy): { key: string; label: string; machine: string; total: UsageTotals }[] {
  // A machine row is named after its machine, and a model row is not a
  // machine's at all — both would only repeat themselves with a tag.
  const tagged = groupBy !== "machine" && groupBy !== "model";
  const rows = reports.flatMap((r) => r.groups.map((g) => ({
    key: `${r.machineId}:${g.key}`,
    label: g.label,
    machine: tagged ? r.machineName : "",
    total: g as UsageTotals,
  })));
  // One model runs on several machines, so its rows belong together.
  if (groupBy === "model") {
    const byModel = new Map<string, { key: string; label: string; machine: string; total: UsageTotals }>();
    for (const r of rows) {
      const seen = byModel.get(r.label);
      if (seen) seen.total = sumUsage([seen.total, r.total]);
      else byModel.set(r.label, { ...r, key: r.label });
    }
    return [...byModel.values()].sort((a, b) => b.total.estimatedCostUsd - a.total.estimatedCostUsd);
  }
  return rows.sort((a, b) => b.total.estimatedCostUsd - a.total.estimatedCostUsd);
}

/** Tokens, short enough for a column: 1.2M, 340k, 812. */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

/** Always with a `~`: the figure is the SDK's list-price estimate, not a bill. */
export function fmtCost(usd: number): string {
  if (usd === 0) return "~$0";
  if (usd < 0.01) return "~$0.01";
  return `~$${usd < 100 ? usd.toFixed(2) : Math.round(usd)}`;
}

/**
 * The level a client starts at (#149).
 *
 * `toolsExpanded` was the switch this replaced — two levels rather than four —
 * so a reader who had it on keeps every call open, and everybody else gets the
 * default. The old key is left where it is: a covey that is rolled back must
 * still find it.
 */
export function startingLod(prefs: { lod?: string; toolsExpanded?: boolean }): Lod {
  return asLod(prefs.lod) ?? (prefs.toolsExpanded ? "full" : DEFAULT_LOD);
}
