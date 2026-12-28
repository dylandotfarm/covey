/**
 * @covey/protocol — shared wire types between the daemon (one per machine)
 * and the TUI client (connects to many daemons at once).
 *
 * Design rules:
 *  - Clients are command-in / event-out. Every command carries a client
 *    generated `commandId` so retries are idempotent.
 *  - Subscriptions start with a snapshot, then stream events tagged with a
 *    monotonically increasing `seq`, then emit `synchronized`. Reconnects
 *    pass `afterSeq` to get a gap-filling replay.
 *  - Shell (sidebar) and thread detail are separate subscriptions so the
 *    sidebar never pays for message bodies.
 */

import { COVEY_EVENT_KINDS, type EventsQuery, type JournalEntry } from "./events.js";
import type { PanelView } from "./panels.js";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 3790;

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

export type MachineId = string; // stable uuid minted by the daemon on first run
export type ProjectId = string;
export type ThreadId = string;
export type ItemId = string;
export type TurnId = string;

export interface MachineInfo {
  machineId: MachineId;
  name: string; // hostname or user label
  os: "linux" | "darwin" | "win32" | string;
  arch: string;
  homeDir: string;
  /** Short commit of the build the daemon runs, e.g. `b9a8b01` or `b9a8b01-dirty`. */
  daemonVersion: string;
  /**
   * The Android app this machine has built and will hand over (#185).
   *
   * Absent on every machine that has never run `pnpm run apk`, which is most of
   * them. A native change moves the app's runtime version and so cannot ship
   * over the air — somebody has to install a binary — and this is how the app
   * offers a link to one instead of making a reader type an address from
   * memory. It is not the update channel: `/updates` carries JavaScript into an
   * app already installed, and this carries a whole app to somebody who chose
   * to install it.
   */
  appBuild?: AppBuild;
  /**
   * Whether this machine could build that app if it were asked (#185).
   *
   * True when the daemon runs out of a checkout that holds `mobile/`. It is
   * not a promise that the build will work — the Android SDK and a JDK are a
   * person's business, and a machine that lacks one says so in the output of
   * the step that failed. It is what lets a client offer the row at all on a
   * machine that has never built an app, which is where the offer is worth
   * most.
   */
  canBuildApp?: boolean;
  /**
   * The build in full, so a client can tell whether this machine runs older
   * code than it does. Optional: a daemon built before this field omits it,
   * and the client says "unknown" rather than guessing.
   */
  build?: BuildInfo;
  protocolVersion: number;
  claudeCodeVersion?: string;
  /**
   * Which Claude Code this machine runs and what else it could run, so the
   * control panel can change it. Absent on a daemon built before the field;
   * `claudeCodeVersion` is then the only thing a client knows.
   */
  claudeInstall?: ClaudeInstall;
  /** Tailscale MagicDNS name, if the daemon is on a tailnet. */
  tailnetName?: string;
  tailnetIps?: string[];
  capabilities: MachineCapabilities;
  /**
   * What the machine is made of and which tools the daemon can run, so a run
   * can place work on it. Absent on a daemon built before runs existed.
   */
  resources?: MachineResources;
  /** Machine-wide defaults, changed from the TUI's machine control panel. */
  settings: MachineSettings;
  /**
   * Where this daemon keeps the repositories it clones: `COVEY_PROJECTS`, else
   * `<COVEY_HOME>/projects` when `COVEY_HOME` is set, else `~/.covey/projects`.
   * Absent on a daemon built before projects were clones.
   */
  projectsDir?: string;
  /**
   * Where a phone can open the web client this daemon serves, without the
   * token. Read when the daemon starts. Absent on a daemon built before the
   * web client existed; empty on a machine with no tailnet and no LAN.
   */
  webAddresses?: WebAddress[];
  /**
   * The models the Claude Code on that machine offers, read from the install
   * itself (`packages/daemon/src/models.ts`). A machine on a newer Claude Code
   * offers newer models with no covey release. Absent on a daemon built before
   * this field, and while the first read is still in flight; the client falls
   * back to `KNOWN_MODELS`.
   */
  models?: ModelChoice[];
  /**
   * The row that Claude Code's own picker calls "Default", so covey can say
   * what "no model set" resolves to on that machine. Its `id` is `""`, which
   * is what covey stores for "no model set".
   */
  claudeDefaultModel?: ModelChoice;
  /**
   * What this machine's session limits resolve to, and what one session costs
   * there. Absent on a daemon built before the field.
   */
  sessionBudget?: SessionBudget;
  /**
   * The extensions this machine holds (#248), as names, scopes, revs and
   * states and nothing else: a client reads the revs of every machine of a
   * fleet to say which one is behind (`extensionNotes`). Absent on a daemon
   * built before the field.
   */
  extensions?: ExtensionSummary[];
  /**
   * Whether the machine secret that `settings.decisions.secret` names holds a
   * value (#206). A boolean, so a client can say "key set" and never sees a
   * value. Absent on a daemon built before the field.
   */
  decisionKeySet?: boolean;
}

/** What a client needs of one extension to compare machines. */
export interface ExtensionSummary {
  name: string;
  scope: ExtensionScope;
  rev: number;
  hash: string | null;
  state: ExtensionState;
  /** The machine that runs the sources of this extension (#248, step 5). Absent when it has none. */
  owner?: ExtensionOwner;
  /** The ids of its sources. */
  sources?: string[];
  /** The ids of its panels (#249). */
  panels?: string[];
  /** Its reference forms (#277), which every client reads to link a token in a reply. */
  references?: ReferenceForm[];
  /** The actions a reply may offer as a link (#277). A client paints `covey:run/<id>` live only for an id named here. */
  actions?: ExtensionAction[];
}

/** The one machine that runs the sources of an extension. Every machine of the scope holds this record. */
export interface ExtensionOwner {
  /** `MachineInfo.machineId`. The name can change; the id does not. */
  id: string;
  /** What a reader calls it, and what a client says in "runs on <machine>". */
  name: string;
}

/** Where one source stands on one machine (#248, step 5). */
export interface SourceInfo {
  id: string;
  /** How often it runs, as the manifest wrote it: `5m`. */
  every: string;
  backfill: boolean;
  /** The owner machine: the only one that runs it. */
  runsOn: string;
  /** True on the owner. */
  runsHere: boolean;
  /**
   *  - `ok`: the last run printed events that passed their schema.
   *  - `failed`: the last run did not, and `reason` says why.
   *  - `waiting`: it runs here and has not run yet.
   *  - `elsewhere`: the owner is another machine, and this one does not run it.
   *  - `stopped`: it runs here, but the extension is not approved, and `reason` says why.
   */
  state: "ok" | "failed" | "waiting" | "elsewhere" | "stopped";
  reason?: string;
  lastRunAt?: string;
  /** How many events the last run made. */
  lastEvents?: number;
  /** What the owner last said about an action it could not run, for a source with no thread to write to. */
  notice?: string;
}

/**
 * The memory a machine spends on live Claude sessions, resolved.
 *
 * `sessionIdleMinutes` and `maxLiveSessions` read `null` for "the daemon's own
 * default", and no client can work out what either default is: the idle one is
 * a constant the daemon holds, and the live one is read from the machine's
 * memory, which differs per machine. So the daemon says, and a control panel
 * can name the number a reader is about to change instead of the word
 * "default". Re-sent with every `machine.updated`.
 */
export interface SessionBudget {
  /** Minutes a thread may idle before its session is released; `0` = never. */
  idleMinutes: number;
  /** Sessions this machine keeps live at one time. */
  liveLimit: number;
  /**
   * What one live session costs in resident memory, in bytes. Measured, not
   * read from the machine, so a panel can price a ceiling before it is set.
   */
  sessionMemoryBytes: number;
}

/**
 * One row of a model picker.
 *
 * `id` is what covey sends to the SDK as `model`, and it is Claude Code's own
 * value: often an alias such as `sonnet` or `opus[1m]` rather than a wire id.
 * An alias is the better thing to store — it names the newest model of that
 * family, so a thread pinned to it follows the install.
 */
export interface ModelChoice {
  /** What covey sends as `model`. `""` means covey sends none. */
  id: string;
  /** Claude Code's name for it, e.g. `Opus (1M context)`. */
  label: string;
  /**
   * The wire id an alias resolves to, e.g. `sonnet` → `claude-sonnet-5`. It
   * matches a model covey stored as a wire id against the row that covers it,
   * so a thread pinned to `claude-sonnet-5` still reads as "Sonnet".
   */
  resolved?: string;
  /** Claude Code's one line about it, e.g. `Sonnet 5 · Efficient for routine tasks`. */
  description?: string;
}

/**
 * Which build a process runs.
 *
 * `committedAt` is the ordering key on purpose. The client and the daemon are
 * on different machines with different clocks, so a local mtime cannot say
 * which of two builds is older. The commit date comes from the git history,
 * which both machines agree on.
 *
 * `builtAt` is a local mtime. It orders nothing across machines; it says when
 * this checkout last compiled, which only has a meaning on its own machine.
 */
export interface BuildInfo {
  /** Short commit of `HEAD`, or null when the process does not run from a checkout. */
  commit: string | null;
  /** Commit date of `HEAD`, ISO 8601. The only field that crosses machines. */
  committedAt: string | null;
  branch: string | null;
  /** True when the checkout has uncommitted changes, so the commit does not describe the code. */
  dirty: boolean;
  /** Newest mtime of the compiled files, ISO 8601. Local to one machine. */
  builtAt: string | null;
}

/**
 * The APIs a decision model may speak (#206). The first four are *decision*
 * APIs: a state and typed questions go in, typed answers come out (TypeSafe's
 * Jev is one). The last two are chat APIs, which the daemon asks the same
 * questions and reads a constrained JSON answer from. One adapter in the
 * daemon for each.
 */
export const DECISION_PROVIDERS = ["typesafe", "aimlapi", "openrouter", "cloudflare", "openai", "anthropic"] as const;
export type DecisionProvider = (typeof DECISION_PROVIDERS)[number];

/**
 * The small model of #206, set like any model: a provider, a model name and the
 * name of a secret that holds the key. The key itself is a machine secret and
 * never part of this record.
 */
export interface DecisionSettings {
  provider: DecisionProvider;
  /** The base URL of the API, without the path. */
  baseUrl: string;
  model: string;
  /** The name of the machine secret that holds the API key. */
  secret: string;
  /**
   * The lowest probability of the chosen answer that covey acts on, from
   * `DECISION_THRESHOLD_MIN` to 1. Absent means `DECISION_THRESHOLD_DEFAULT`.
   * Below it, covey reads the answer as "not sure" and sends the turn.
   */
  threshold?: number;
}

/**
 * One question for the decision model (#313). The three kinds are the ones the
 * decision APIs take: `noul` is a chance from 0 to 1 that the answer is yes,
 * `choice` is one key of `criteria`, and `score` is a place on the ordered
 * list `criteria`, as a number from 0 (the first) to 1 (the last).
 */
export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

/**
 * One answer, as covey read it against the threshold. `p` is the probability
 * of the answer covey reads, and `null` when the host gave none; `sure` is
 * `p >= threshold`, and true when `p` is `null`, because a host that says
 * nothing is taken at its word.
 */
export type DecisionAnswer =
  | { type: "noul"; noul: number; p: number; sure: boolean }
  | { type: "choice"; choice: string; p: number | null; sure: boolean; probabilities?: Record<string, number> }
  | { type: "score"; score: number; level: string; p: number | null; sure: boolean; probabilities?: Record<string, number> };

/** What `decision.ask` (`covey decide`) gives back. */
export interface DecisionReport {
  /** The model the machine named. */
  model: string;
  threshold: number;
  answers: Record<string, DecisionAnswer>;
}

/** A change to the decision model. `threshold: null` clears the field, so the default applies. */
export type DecisionPatch = Partial<Omit<DecisionSettings, "threshold">> & { threshold?: number | null };

/** The threshold of a decision model that names none. */
export const DECISION_THRESHOLD_DEFAULT = 0.7;
/** The lowest threshold covey takes: below one half, the other answer is likelier. */
export const DECISION_THRESHOLD_MIN = 0.5;

/** A threshold covey accepts, or `null`. A value out of range is refused, never moved. */
export function decisionThresholdOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= DECISION_THRESHOLD_MIN && value <= 1 ? value : null;
}

/** The threshold in force for a record. */
export function decisionThreshold(d: Pick<DecisionSettings, "threshold"> | null | undefined): number {
  return decisionThresholdOf(d?.threshold) ?? DECISION_THRESHOLD_DEFAULT;
}

/**
 * Defaults that belong to the *machine*, not to the client: they hold no matter
 * which TUI opens a thread there, and survive a daemon restart (they live in
 * `daemon.json`). `null` means "no opinion" — fall back to the project's
 * setting, then to the user's own Claude configuration.
 */
export interface MachineSettings {
  /** Model for new threads on this machine. */
  defaultModel: string | null;
  /** Permission mode for new threads on this machine. */
  defaultPermissionMode: PermissionMode | null;
  /**
   * Incremental text for new threads on this machine. `null` means off, the
   * same as `false`; it is nullable so the field matches the two beside it.
   */
  defaultStreaming: boolean | null;
  /**
   * How long a thread may sit idle before the daemon stops its Claude session
   * and gives the memory back. `0` keeps every session for ever. Absent or
   * `null` means the daemon's own default.
   *
   * The next message starts a new process and resumes the transcript, so the
   * conversation is not lost — it costs about a third of a second.
   */
  sessionIdleMinutes?: number | null;
  /**
   * How many Claude sessions this machine keeps live at one time. Above the
   * limit the daemon releases the least recently used session that is not
   * busy. Absent or `null` means a limit derived from the machine's memory.
   */
  maxLiveSessions?: number | null;
  /**
   * Whether this daemon serves the web client for a phone. Absent or `null`
   * means off. One machine serves it, whatever fleet it is in; the TUI keeps it
   * to one, and the machine's control panel turns it on and off.
   */
  webEnabled?: boolean | null;
  /**
   * Whether a watch archives its thread when the pull request merges. Absent
   * or `null` means the daemon's default, which is on; only `false` turns it
   * off.
   *
   * A merged pull request is the end of the loop, so the thread has nothing
   * left to do: covey writes the merge as a note and puts the thread away,
   * rather than spending a turn on an agent that can only answer "it merged".
   * Off, the merge arrives as a turn and the thread stays on the screen.
   */
  archiveOnMerge?: boolean | null;
  /**
   * Whether this machine keeps a copy of the conversations of the other
   * machines of its fleet, so that they can be read and continued here while
   * their machine is away. Absent or `null` is the default, which is on.
   */
  keepCopies?: boolean | null;
  /**
   * The small model that makes mechanical watch decisions (#206). Absent or
   * `null` means off: a machine that sets none behaves as covey always did.
   */
  decisions?: DecisionSettings | null;
  /**
   * Which fleet this machine belongs to. Absent or `null` means the default
   * fleet, `DEFAULT_FLEET`.
   *
   * A fleet is how a reader keeps two sets of machines apart — work and
   * personal, on one tailnet. It is the machine's own answer and not the
   * client's, so every client that dials the machine groups it the same way.
   * The separation is real: a repository list, a project pool and a run's
   * placement all stay inside one fleet.
   */
  fleet?: string | null;
  /**
   * Which `claude` this machine's sessions run, as an absolute path. `null` or
   * absent means the first `claude` on the PATH, then the installers' places.
   * Set it through `machine.setClaude`, which checks the path first.
   */
  claudePath?: string | null;
  /**
   * Which addresses the daemon listens on: `loopback`, `tailnet` (plus
   * loopback), `all`, or one address. Changed while the daemon runs: it
   * closes its listeners and opens new ones, and the connections already
   * open stay open. Absent on a daemon built before it could be changed.
   */
  bind?: string;
}

export interface MachineCapabilities {
  claude: boolean;
  worktrees: boolean;
  moveThreads: boolean;
  /**
   * This machine can write out speech (#180): `COVEY_TRANSCRIBE_URL` names a
   * service, or it is unset and the default one is assumed.
   *
   * Read it one way only. `false` means somebody turned the feature off by
   * name, and a client may keep a recording at home rather than send it. Every
   * other value means ask: `undefined` is a daemon built before this field,
   * and `true` is only "a URL is set" — which is the default on a machine that
   * has never heard of this feature and will answer `unavailable` to the first
   * recording it gets. A client that minds the bytes remembers that answer
   * rather than trusting this.
   */
  transcribes?: boolean;
  /** The kinds of agent this daemon can drive. `acp` is listed when at
   *  least one agent in `agents` is installed. */
  providers: ProviderName[];
  /**
   * The agents this machine can drive over the Agent Client Protocol (#250),
   * besides Claude Code. Each row is an agent covey knows how to start, with
   * whether its binary is on this machine. Absent on a daemon built before
   * ACP.
   */
  agents?: AcpAgentInfo[];
}

/**
 * `claude` is Claude Code through its SDK. `acp` is any agent that speaks the
 * Agent Client Protocol; `Thread.agent` says which one.
 */
export type ProviderName = "claude" | "acp";

/** One agent a machine can drive over ACP (#250). */
export interface AcpAgentInfo {
  /** The id a thread stores in `Thread.agent`: `opencode`, `goose`, … */
  id: string;
  /** The name to show: `OpenCode`, `Goose`, … */
  name: string;
  /** The binary covey starts is on this machine's PATH. */
  installed: boolean;
}

/**
 * What a machine is made of, and what the daemon can run on it.
 *
 * Read in the daemon, never over `ssh`. The daemon starts from a login shell
 * (often through `nvm`), and a non-interactive `ssh` session does not, so the
 * two resolve different `PATH`s. An agent inherits the daemon's, so the
 * daemon's is the only answer a run can place work with.
 *
 * Optional on `MachineInfo`: a daemon built before this existed omits it, and
 * a run says "unknown" rather than guessing.
 */
export interface MachineResources {
  /** Logical cores. */
  cpuCount: number;
  totalMemoryBytes: number;
  /**
   * How many run members this machine should take at once, from its cores and
   * its memory. See `concurrencyLimit`.
   */
  concurrency: number;
  /** Where a member's throwaway `COVEY_HOME` goes on this machine. */
  tmpDir: string;
  /** The `PATH` the daemon resolved the tools with, for when one is missing. */
  path: string;
  /**
   * The tools the daemon found, in the order it looked. The first entry for a
   * name is the one the `PATH` resolves to; a later entry with the same name is
   * another copy somewhere else, which is how the run of 2026-09-16 found the
   * one machine with an old `/usr/bin/node` to reproduce against.
   */
  tools: MachineTool[];
  /** When the daemon read all this. */
  readAt: string;
}

/** One program the daemon can run. */
export interface MachineTool {
  /** `gh`, `pnpm`, `tmux`, `node` … */
  name: string;
  /** Absolute path, as the daemon resolved it. */
  path: string;
  /** First word of `--version`, or null when it would not say. */
  version: string | null;
}

/** The tool names a daemon probes. A run places work by these names. */
export const PROBED_TOOLS = ["git", "gh", "node", "pnpm", "npm", "tmux", "docker", "rg"] as const;

/** Whether a machine can run a tool, by name. */
export function hasTool(r: MachineResources | undefined, name: string): boolean {
  return !!r?.tools.some((t) => t.name === name);
}

/**
 * How many members a machine should take at once.
 *
 * An agent spends most of its time waiting on the API, so cores are a loose
 * bound; a build is what makes two agents on one machine hurt each other, and
 * on a small machine memory binds first. The Pi of the run of 2026-09-16 — four
 * cores, 8 GB — gets four, and it took five by hand.
 */
export function concurrencyLimit(cpuCount: number, totalMemoryBytes: number): number {
  const byMemory = Math.floor(totalMemoryBytes / (1.5 * 1024 * 1024 * 1024));
  return Math.max(1, Math.min(cpuCount, byMemory));
}

// ---------------------------------------------------------------------------
// Updating a machine (the daemon updates its own checkout, then restarts)
// ---------------------------------------------------------------------------

/** Where the daemon's own code came from, so the TUI can say what it would pull. */
/**
 * One address a phone can open the web client at. `kind` says which network
 * carries it, and so whether the token is needed: a tailnet peer is
 * authenticated by `whois`, and every other address needs the token.
 */
export interface WebAddress {
  kind: "tailnet" | "lan" | "mdns";
  /** `http://host:port/`, with no token in it. */
  url: string;
  /** Whether the daemon listens on this address as it is bound now. */
  reachable: boolean;
}

/**
 * What a connected client needs to reach this daemon from another address.
 *
 * The browser keeps the token per address, so a page that connected over the
 * tailnet holds nothing the same page at the LAN address can read. The daemon
 * hands the token to any connection it has already accepted — a tailnet peer
 * is the owner, and a loopback or token client holds it already — and the
 * page turns it into a link per address that carries the token one time.
 */
export interface MachineAccess {
  token: string;
  addresses: WebAddress[];
  /**
   * The other machines this one knows of, each with a URL that reaches it from
   * somewhere else: a tailnet name or address, never loopback. The TUI hands
   * the list to every machine it is connected to (`machine.peers`). Absent on
   * a daemon that has not been given one, which reads as an empty list.
   *
   * Two readers, and the list is the same for both. The page a daemon serves
   * dials every entry, so one address on a phone shows the whole fleet. And
   * `covey threads` reads it to find the other machines a project runs on, so
   * an agent on one machine can read the work of a thread on another.
   * The list went only to the machine that served the page before that; a
   * machine that serves no page is exactly where an agent asks the question.
   *
   * This is not a fleet. A fleet is what the reader groups machines into
   * (`MachineSettings.fleet`); this list is every machine, whatever fleet each
   * one is in. A caller that wants one fleet asks each machine what fleet it
   * is in, because the machine owns that setting.
   *
   * An entry carries the token of a machine the tailnet cannot authenticate,
   * so the wider reach is a credential on more disks: it is written to
   * `daemon.json`, mode `0600`, on every connected machine instead of on the
   * one that serves the page. Every machine of the list is the same reader's
   * and holds that reader's work already, which is what makes the trade sound
   * — but it is the cost of the second reader, so weigh it before this list
   * reaches anything that is not covey.
   */
  peers?: PeerMachine[];
  /**
   * What `peers` was called before fleets took the word.
   *
   * A daemon older than fleets answers under this name, and a client is not
   * always in step with the daemon it dials: the phone takes its bundle over
   * the air from one machine and very often dials another. So a reader is
   * `a.peers ?? a.fleet ?? []`. Never written by a daemon that knows `peers`.
   */
  fleet?: PeerMachine[];
}

/** One machine the page dials, as a phone reaches it. */
export interface PeerMachine {
  name: string;
  /** `ws://host:port`, reachable from the phone. */
  url: string;
  /** The token for a machine the phone cannot reach through the tailnet. */
  token?: string;
  machineId?: MachineId;
}

export interface MachineSource {
  /** Git checkout the daemon is running out of; null when installed some other way. */
  root: string | null;
  branch: string | null;
  /** Short commit hash. */
  commit: string | null;
  subject: string | null;
  /** True when the checkout has uncommitted changes — a pull may refuse. */
  dirty: boolean;
  remote: string | null;
  /** False when there is nothing to pull from; `reason` says why. */
  canUpdate: boolean;
  reason?: string;
}

/**
 * One step of a long job the daemon runs on its own machine.
 *
 * Two jobs share these: the update (`pull`, `install`, `build`, `restart`) and
 * the Android app build (`install`, `prebuild`, `apk`). They share the step
 * record as well, so a client paints progress for both the same way.
 */
export type UpdateStepName = "pull" | "install" | "build" | "restart" | "prebuild" | "apk" | "verify";

export interface UpdateStep {
  name: UpdateStepName;
  /** Human label for the TUI, e.g. "pull". */
  label: string;
  /** The command as run, for the log. */
  command: string;
  status: "pending" | "running" | "ok" | "failed" | "skipped";
  /** Tail of the combined stdout/stderr, bounded so progress can stream. */
  output: string;
  exitCode: number | null;
  /** Why a step was skipped, or extra colour on a failure. */
  note?: string;
}

/**
 * A run of update-and-restart. Like timeline items, the whole record is re-sent
 * on every change (no delta channel), so a client that connects mid-update sees
 * the same thing as one that watched from the start.
 */
export interface MachineUpdate {
  id: string;
  machineId: MachineId;
  state: "running" | "succeeded" | "failed" | "restarting";
  steps: UpdateStep[];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  fromCommit: string | null;
  toCommit: string | null;
}

/**
 * The Android app a machine holds, ready to hand over at `/apk` (#185).
 *
 * `version` is the binary's own, which is what decides the bundles it will
 * accept, and is read from the generated gradle file rather than from inside
 * the package.
 */
export interface AppBuild {
  version: string;
  builtAt: string;
  bytes: number;
}

/**
 * A run of `pnpm install`, `expo prebuild` and `assembleRelease` in `mobile/`.
 *
 * The record is re-sent whole, as `MachineUpdate` is, so a client that arrives
 * in the middle of a build sees what one that watched from the start sees — and
 * a client that connects while one runs is sent it once, there and then,
 * because the next report may be half an hour away. It is a long job, so the
 * call that starts it answers at once and the progress arrives as pushes.
 *
 * Those pushes land at a step's boundary and nowhere else. The updater streams
 * its output because an update takes a minute and a reader watches it; this
 * takes forty, and a message per chunk of gradle's output is tens of megabytes
 * to every client, including a phone, to paint a line that changes three times.
 * `steps[].output` is the tail a failure is diagnosed from, not a stream.
 *
 * This does **not** export the bundle `/updates` serves. The two are separate
 * acts on purpose: an APK is installed by a person who chose to, and a bundle
 * lands in every installed app of that runtime version, silently.
 */
export interface AppBuildRun {
  id: string;
  machineId: MachineId;
  state: "running" | "succeeded" | "failed";
  steps: UpdateStep[];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** What the machine holds now the run is over, so a client need not re-ask. */
  built: AppBuild | null;
}

/**
 * One `claude` on a machine: where it is, and the version it reports.
 */
export interface ClaudeBinary {
  path: string;
  /** What `claude --version` says; null when it would not run. */
  version: string | null;
}

/**
 * Which `claude` a machine's sessions run.
 *
 * Covey runs the Claude Code the user installed, and ships none of its own:
 * the Agent SDK is the protocol, and the daemon points it at the user's
 * binary on every query. So `claude update` reaches covey at the next
 * session, and a model the user's own Claude Code knows is a model every
 * covey thread knows.
 *
 * A machine with no `claude` runs nothing and says so in `reason`, which
 * names the installer and `!claude /login`.
 */
export interface ClaudeInstall {
  /** The Claude Code version in force; null when there is none, or it would not say. */
  version: string | null;
  /** The `claude` covey runs; null when the machine has none. */
  path: string | null;
  /** True when a reader picked `path`; false when it is the first one covey found. */
  chosen: boolean;
  /** Why there is no `claude`, or why the pick is not what runs. */
  reason?: string;
  /** The Claude Code the Agent SDK was built and tested with, e.g. `2.1.280`. */
  tested: string | null;
  /** Set when `version` is outside the range the SDK was tested with. */
  warning?: string;
  /**
   * Every `claude` on the machine, with its version. Absent until a client
   * asks with `machine.claudeVersions`, because each one is a process to run.
   */
  found?: ClaudeBinary[];
}

/**
 * A run of `claude update` on one machine.
 *
 * Re-sent whole and broadcast, as `MachineUpdate` and `AppBuildRun` are: one
 * machine runs one daemon, and every client of it watches the same row. No
 * restart follows, because covey finds the `claude` again for every session.
 */
export interface ClaudeInstallRun {
  id: string;
  machineId: MachineId;
  state: "running" | "succeeded" | "failed";
  /** The `claude` that was updated. */
  path: string | null;
  steps: UpdateStep[];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** The version it reports after the update, when the run succeeded. */
  version: string | null;
}

// ---------------------------------------------------------------------------
// Domain
// ---------------------------------------------------------------------------

export interface Project {
  id: ProjectId;
  title: string;
  /**
   * Absolute path on the owning machine. For a `clone` this is the bare
   * repository, `<projectsDir>/<owner>/<repo>/repo.git`, and the threads'
   * worktrees sit beside it. For a `checkout` it is the directory the user
   * pointed covey at.
   */
  workspaceRoot: string;
  /** Normalised git remote (e.g. github.com/org/repo) used to correlate the
   *  same repository across machines. */
  repositoryIdentity: string | null;
  /**
   * How the project came to be on this machine.
   *  - `clone`: covey cloned `remoteUrl` into its projects directory. Every
   *    thread works in a worktree branched from the remote's default branch.
   *  - `checkout`: a directory the user pointed covey at, from before projects
   *    were clones. No new project is made this way; the rows that exist keep
   *    working, with worktrees under `<root>/.covey/worktrees`.
   *  - `local`: a project with no repository, named by the reader. The daemon
   *    makes one directory for it and every thread of it works in that
   *    directory, so the project is a place to chat, to automate and to keep
   *    files rather than a change to land.
   * Absent on a row written before this field existed, which reads as `checkout`.
   */
  kind?: "clone" | "checkout" | "local";
  /** The URL covey cloned. Set on a `clone`; absent on a `checkout`. */
  remoteUrl?: string;
  /**
   * What makes the same local project on two machines one project in the
   * sidebar: `localProjectId` of the name the reader gave it, set once and
   * never changed. `title` is the reader's to rename; this is not, because a
   * rename on one machine would otherwise split the pool.
   * Set on a `local` project and on no other.
   */
  localId?: string;
  /**
   * The project a *project chat* is about, on the same machine. Set on the
   * hidden local project that holds such a chat (`chatLevel`), and on no other.
   */
  chatOf?: ProjectId;
  /**
   * Set on the hidden project of a chat that another machine continued while
   * this one was away. The conversation lives there now, so this machine does
   * not count as the holder of the chat (`chatProjectOf`).
   */
  movedTo?: { machineId: MachineId } | null;
  /**
   * The branch the project works from. Every new thread branches from
   * `origin/<baseBranch>`, and every pull request a thread opens targets it.
   * Absent, the remote's default branch is the base. Set it to work on one
   * feature branch over many threads instead of on `main`.
   */
  baseBranch?: string;
  /**
   * "No checks counts as ready": a pull request with no checks may merge once
   * the review and the other rules allow it. Absent or false, a change with no
   * checks never merges by itself, because nothing tested it. A failing,
   * pending or stale check refuses either way. Read by the watch of every
   * thread of the project; the reader sets it on a project with no forge.
   */
  noChecksReady?: boolean;
  defaultModel: string | null;
  /**
   * The names of the secrets this project holds, sorted, and never a value
   * (#126). A name is not a secret and the sidebar needs it to paint the
   * editor, so it rides on the record; the value stays in the daemon's
   * database and reaches nothing but the environment of a session.
   * Absent on a project written before secrets existed.
   */
  secretKeys?: string[];
  /**
   * When the reader put the project away, or absent while it is in use.
   *
   * An archive is a fold and nothing more: the clone stays, the threads stay,
   * a session that runs goes on running, and the pull requests covey watches
   * are still watched. What changes is where the project is painted — inside
   * the sidebar's archived section rather than in the list above it — so a
   * reader with forty projects sees the five they work in. `project.delete`
   * is the other act, and it takes the rows and the threads away for good.
   */
  archivedAt?: string;
  /**
   * The addresses that the project's forge gives `#N` and `!N` (#282), with
   * `{n}` where the number goes. The daemon sets them when it sends the
   * project, from the forge preset of the project (`forge.links` in its
   * manifest). A key that is absent means no link: `#N` or `!N` stays text.
   * The local forge gives none, so `#N` in that project never opens GitHub.
   */
  links?: ForgeLinks;
  createdAt: string;
  updatedAt: string;
}

/**
 * The links of a forge (#282). `issue` is the address of `#N`, and `change`
 * is the address of `!N`. Each holds `{n}` where the number goes. On GitHub,
 * `#N` is an issue or a pull request, and the issue address opens both; on
 * GitLab, `#N` is an issue and `!N` is a merge request.
 */
export interface ForgeLinks {
  issue?: string;
  change?: string;
}

/** Live git facts about a project, read on demand (branches move). */
export interface ProjectGit {
  isRepo: boolean;
  /** Repo root — differs from `workspaceRoot` when the project is a subdirectory. */
  root: string | null;
  /** Branch checked out in the project directory; null when HEAD is detached. */
  currentBranch: string | null;
  /** Ref to branch from for `worktree-default`: `origin/main` whenever a remote
   *  has a default branch, else the local "main"/"master". */
  defaultBranch: string | null;
  /** False in a repo with no commits yet, where worktrees cannot be created. */
  hasCommits: boolean;
}

// ---------------------------------------------------------------------------
// Secrets (#126)
// ---------------------------------------------------------------------------

/**
 * One secret, as everything but the daemon may know it: a name and where it
 * comes from. There is no field for the value here, and that is the whole
 * design — a value leaves the daemon's database for one destination only, the
 * environment of the Claude session that runs the thread.
 */
export interface SecretEntry {
  /** The environment variable name, e.g. `STRIPE_KEY`. */
  key: string;
  /** `project` for the project's environment, `thread` for one thread's own. */
  scope: SecretScope;
  /** True on a thread entry that hides a project entry of the same name. */
  overrides?: boolean;
  updatedAt: string;
}

/**
 * `machine` is an extension's secret (#248): one value per name on one
 * machine, given only to a command whose manifest names it, and never put in
 * the environment of a session. `ownerId` is empty for it.
 */
export type SecretScope = "project" | "thread" | "machine";

/** One change to make: a value to store, or `null` to take the name away. */
export interface SecretWrite {
  key: string;
  value: string | null;
}

/**
 * Names covey sets itself, or that the session needs as it found them. A
 * secret may not take one of these: a thread whose `PATH` the reader replaced
 * by hand would start no tools, and a thread whose `COVEY_THREAD_ID` was
 * rewritten would file its work under somebody else's thread.
 */
export const RESERVED_SECRET_KEYS = ["PATH", "HOME", "USER", "SHELL", "PWD", "TMPDIR", "NODE_ENV"];

/**
 * Why this name cannot be a secret, or `null` when it can. Pure, and shared:
 * the daemon refuses on it and the client says the same sentence before it
 * sends anything.
 */
export function secretKeyError(key: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return `${JSON.stringify(key)} is not an environment variable name: use letters, digits and underscore, and do not start with a digit`;
  }
  if (key.startsWith("COVEY_")) return `${key} belongs to covey: a name that starts with COVEY_ is covey's own`;
  if (RESERVED_SECRET_KEYS.includes(key)) return `${key} is what the session needs to run: pick another name`;
  return null;
}

// ---------------------------------------------------------------------------
// A project with no repository
// ---------------------------------------------------------------------------

/**
 * The identity of a local project: a slug of the name the reader gave it.
 *
 * The name is the identity as well as the first title, because the identity is
 * what folds the same local project on two machines into one row. So covey
 * slugs it once, at creation, and never again. `My Notes` and `my notes` are
 * one project, as `github.com/Acme/Api` and `github.com/acme/api` are one
 * repository; the title keeps the case the reader typed, and a later rename
 * moves the title alone.
 *
 * The answer is one path segment, because it names the project's directory.
 */
export function localProjectId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.\-]+/, "")
    .slice(0, 64)
    .replace(/[.\-]+$/, "");
}

/**
 * Why this name cannot be a local project, or `null` when it can. Pure, and
 * shared the way `secretKeyError` is: the daemon refuses on it and the client
 * says the same sentence before it sends anything.
 */
export function localProjectError(name: string): string | null {
  if (!name.trim()) return "a local project needs a name";
  if (!localProjectId(name)) {
    return `${JSON.stringify(name.trim())} leaves covey no name to make a directory from: use letters, digits, spaces, and . _ or -`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The covey chat (#247)
// ---------------------------------------------------------------------------

/**
 * The identity of the covey chat's project: a local project that the daemon
 * makes itself, where the reader talks to covey about covey as a whole.
 *
 * The leading dot is the point. `localProjectId` strips a leading dot, so no
 * name a reader types can come out as this one, and the reader's own local
 * project called `covey` stays theirs.
 */
export const COVEY_CHAT_LOCAL_ID = ".covey";

/**
 * How much of covey a chat is about. The three chats are one feature and
 * differ in reach alone: `covey` is every fleet, `fleet` is the fleet of the
 * machine that holds the chat, and `project` is one project on every machine
 * of its pool.
 */
export type ChatLevel = "covey" | "fleet" | "project";

/** The identity of a machine's fleet chat. It follows the machine when the fleet is renamed, because it names none. */
export const FLEET_CHAT_LOCAL_ID = ".covey-fleet";

/** The identity of the chat about one project of this machine. */
export function projectChatLocalId(projectId: ProjectId): string { return `.covey-project-${projectId}`; }

/** Which chat a project holds, or null for a project of the reader's. */
export function chatLevel(p: Pick<Project, "kind" | "localId"> | null | undefined): ChatLevel | null {
  if (!p || p.kind !== "local" || !p.localId) return null;
  if (p.localId === COVEY_CHAT_LOCAL_ID) return "covey";
  if (p.localId === FLEET_CHAT_LOCAL_ID) return "fleet";
  return p.localId.startsWith(projectChatLocalId("")) ? "project" : null;
}

/**
 * True for the project of a chat, whatever its level. Every client leaves it
 * out of the project list: the title row, the fleet row and the project row
 * are the ways in.
 */
export function isChatProject(p: Pick<Project, "kind" | "localId"> | null | undefined): boolean {
  return chatLevel(p) !== null;
}

/**
 * What a chat may act on, as its daemon answers `admin.check`. `covey admin`
 * reads it to know which machines it may dial and which projects it may name.
 */
export interface AdminReach {
  level: ChatLevel;
  /** Set on a project chat: the project on the chat's own machine. */
  projectId?: ProjectId;
  title?: string;
  /** Set on a project chat whose project may be on other machines: `projectPool`. */
  pool?: string;
}

/**
 * One row of a machine's setup checklist (#252): a tool covey or its reader
 * needs, whether this machine has it, and the one thing to do when not.
 *
 * The daemon reads every row on its own machine, because the tool and the
 * login are what an agent on that machine inherits.
 */
export interface SetupRow {
  id: SetupRowId;
  /** The tool's name, for example `GitHub CLI`. */
  label: string;
  /** What the row needs. A machine with no `required` row missing can run a thread. */
  need: "required" | "recommended" | "optional";
  /** True when the tool is there and logged in, or needs no login. */
  ok: boolean;
  /**
   * Which of the row's causes it is, when it is not `ok` (#132): the tool is
   * not installed, it is not logged in, its login has expired, its service
   * does not run, or covey could not read it.
   */
  cause: SetupCause | null;
  /** One sentence, for example `2.1.3, logged in with claude.ai`. Never a credential. */
  detail: string;
  /**
   * The `!` command that mends the row, without the `!`, or `null` when no
   * command does. The tool's own flow takes the credential; covey never sees it.
   */
  command: string | null;
  /** What to do when no command does it, for example a URL to install from. */
  hint: string | null;
}

export type SetupRowId = "claude" | "gh" | "glab" | "tailscale" | "android";
export type SetupCause = "not-installed" | "logged-out" | "expired" | "not-running" | "unreadable";

/**
 * The commands the covey chat may send through `admin.command`. Each one is
 * an ordinary command that a client already sends; the tier adds the gate and
 * the approval, and nothing else.
 */
export const ADMIN_COMMANDS = [
  "project.create", "project.update", "project.archive", "project.delete", "project.setSecrets", "machine.setSecrets",
  "thread.create", "thread.rename", "thread.archive", "thread.delete", "thread.setModel", "thread.setSecrets",
  "model.apply", "turn.send", "machine.settings",
] as const satisfies readonly Command["type"][];

/**
 * The admin commands that wait on the reader's approval. A delete takes rows,
 * transcripts and worktrees away, and nothing gives them back.
 */
export const ADMIN_DESTRUCTIVE = ["project.delete", "thread.delete"] as const satisfies readonly Command["type"][];

/**
 * Where an extension applies (#248). The same three scopes as a model choice:
 * all of covey, one fleet, or one project. `fleet` is the fleet's key
 * (`fleetKey`, lowercase) and `pool` is the project's `projectPool` key, so a
 * project's extension reaches the project on every machine of its pool.
 */
export type ExtensionScope =
  | { kind: "covey" }
  | { kind: "fleet"; fleet: string }
  | { kind: "project"; pool: string };

/**
 * Where an extension stands on one machine.
 *
 *  - `unapproved`: nobody approved it, so it runs nothing.
 *  - `approved`: the files and the scope are what a person approved.
 *  - `suspended`: a person approved it once, and a file or the scope changed
 *    since. It runs nothing until a person approves the new hash.
 *  - `disabled`: a person approved it and then switched it off. It runs
 *    nothing, and the approval, the files and the hash are kept, so
 *    `extension.enable` brings it back at once.
 *  - `invalid`: the directory cannot be read as an extension.
 */
export type ExtensionState = "unapproved" | "approved" | "suspended" | "disabled" | "invalid";

/** One extension on one machine, as `extension.list` answers. */
/** One verb of a `forge.test` report. */
export interface ForgeTestRow {
  verb: string;
  mode: "read" | "write";
  /** `ok`: the answer passed its schema. `failed`: said why in `detail`. `skipped`: nothing to try it with, or a write. */
  status: "ok" | "failed" | "skipped";
  /** The answer in one line, or the reason, in the words of the command. */
  detail: string;
  ms?: number;
}

/** What `forge.test` found: the preset in use, and each verb of the table. */
export interface ForgeTestReport {
  preset: { name: string; source: "built-in" | "extension"; refused?: string };
  rows: ForgeTestRow[];
  /** The answer of a single verb, checked, when `verb` was named. */
  answer?: unknown;
}

/** What `covey rule test` answers. */
export interface RuleTestReport {
  /** The kind and the data that were tested, with what the event would have carried. */
  event: { kind: string; data: Record<string, unknown> };
  /** Each rule that matched, and where it came from. */
  matched: { rule: string; source: string; actions: string[] }[];
  /** The acts in the order they would run. */
  plan: { rule: string; action: string; events: number }[];
  /** Rules of an extension that are not in force, and why. */
  notInForce: { extension: string; why: string }[];
  /** Set when the event is one a source prints: whose source, and the machine that runs it. */
  from?: string;
}

export interface ExtensionInfo {
  name: string;
  scope: ExtensionScope;
  /** The set's revision, which goes up by one at each save that changed it. */
  rev: number;
  /** The hash of the files on disk now; `null` when they cannot be read. */
  hash: string | null;
  /** The hash a person approved, or `null`. */
  approvedHash: string | null;
  state: ExtensionState;
  /** Why it is `suspended` or `invalid`, in a sentence that names the file. */
  reason?: string;
  /** The skills it hands to a session, by directory name. */
  skills: string[];
  /** The secrets its manifest names. A command of this extension gets these and no others. */
  secrets: string[];
  /** The names in `secrets` that this machine holds no value for. Any of them suspends the extension here. */
  missingSecrets?: string[];
  /** What the manifest declares that this covey does not run yet. */
  unsupported: string[];
  /** The forge verbs this extension provides (#251), when its manifest has a `forge`. */
  forge?: string[];
  /** The ids of the rules it holds (#251, step 4). */
  rules?: string[];
  /** The machine that runs its sources, when it has any (#248, step 5). */
  owner?: ExtensionOwner;
  /** Its sources, and where each one stands on this machine. */
  sources?: SourceInfo[];
  /** Its panels, and where each one stands on this machine (#249). */
  panels?: PanelView[];
  /** The reference forms it defines (#277): a short token in a reply that links to an address. */
  references?: ReferenceForm[];
  /** The actions a reply may offer as a link (#277), by id and label. */
  actions?: ExtensionAction[];
}

/**
 * An action of an extension (#277): what a `[label](covey:run/<id>)` link in an
 * agent's reply may run. The manifest holds the command and a reply holds only
 * the id, so a reply cannot choose what runs. The label is the manifest's.
 */
export interface ExtensionAction {
  id: string;
  label: string;
}

/**
 * A reference form (#277): a prefix and a shape, never a pattern. `ABC-` then
 * digits is the token `ABC-123`, and `url` is the address it opens, with `{n}`
 * where the digits go. Only `digits` is a shape today.
 */
export interface ReferenceForm {
  prefix: string;
  then: "digits";
  url: string;
}

/** The whole of one extension, for a move between machines (#248, step 1b). */
export interface ExtensionBundle {
  name: string;
  scope: ExtensionScope;
  rev: number;
  /** The hash of `files` as the sender read them. The receiver hashes its own copy and refuses a difference. */
  hash: string;
  /** Path (inside the directory) to base64 bytes. */
  files: Record<string, string>;
  /** The owner of its sources on the machine it was read from. A machine that holds no record takes it; one that does keeps its own. */
  owner?: ExtensionOwner;
}

/** The manifest's name for the file and the directory of an extension. */
export const EXTENSION_MANIFEST = "covey-extension.json";

/** The one name an extension may not take: the built-in default preset's. */
export const EXTENSION_RESERVED_NAME = "covey";

/**
 * The first words of covey's own event kinds. An extension's name is the front
 * of every kind its sources print, so none may take one. The list is read from
 * `COVEY_EVENT_KINDS`, so a new kind adds its word here too.
 */
export const COVEY_KIND_PREFIXES: readonly string[] = [...new Set(COVEY_EVENT_KINDS.map((k) => k.split(".")[0]!))];

/** `null` when `name` is a name an extension directory may have, else the reason. */
export function extensionNameError(name: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) return `"${name}" is not an extension name: use 1 to 40 lowercase letters, digits and hyphens, and start with a letter or a digit`;
  if (name === EXTENSION_RESERVED_NAME) return `"${name}" is the name of covey's own default rules`;
  if (COVEY_KIND_PREFIXES.includes(name)) return `"${name}" is the first word of covey's own event kinds, and an event a source prints would pass for one of them`;
  return null;
}

export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "bypassPermissions";

export type SessionStatus =
  | "idle"
  | "starting"
  | "running"
  | "waiting" // blocked on an approval / question
  | "interrupted"
  | "error";

/**
 * The `client` name the TUI gives at `hello`. It is the one client a person
 * types into, so a thread that any other connection creates is machinery
 * unless the command itself says otherwise. Self-declared — see `ThreadOrigin`.
 */
export const USER_CLIENT = "covey-tui";

/**
 * The `client` name the web client gives at `hello`. A person types into it
 * too, from a phone, so a thread it creates is the person's — see `isUserClient`.
 */
export const WEB_CLIENT = "covey-web";

/**
 * The `client` name the React Native client gives at `hello` (#168).
 *
 * A third client a person types into, beside the TUI and the page. It is named
 * separately rather than borrowing `WEB_CLIENT` because the two are not the
 * same client and a daemon's log should say which one is on the other end —
 * they reach a machine over the same socket but they are built, updated and
 * installed by different routes.
 */
export const APP_CLIENT = "covey-app";

/** True when a person types into this client, so the threads it creates are
 *  the person's and not a program's. Self-declared, like the name itself. */
export function isUserClient(client: string | undefined): boolean {
  return client === USER_CLIENT || client === WEB_CLIENT || client === APP_CLIENT;
}

/**
 * Who asked for a thread.
 *
 * `client` is self-declared: a connection states its name at `hello` and the
 * daemon has no way to check it. This is a hint for the person reading the
 * sidebar, and never a security boundary. Do not put a permission on top of it.
 */
export interface ThreadOrigin {
  /** `agent` means a program asked for this thread, and not a person. */
  by: "user" | "agent";
  /** The name the connection that created the thread gave at `hello`. */
  client?: string;
  /**
   * The thread that started this one, on the same machine. The sidebar paints
   * a child under its parent. A parent the sidebar cannot find is ignored, and
   * the child stays a top-level row: a thread is never hidden by a link that
   * leads nowhere.
   *
   * A caller sets this, in one of two ways. The command carries it, or the
   * connection named its own thread at `hello` and the daemon fills it in for
   * every thread that connection creates. The daemon cannot work out which
   * thread a program speaks for, so the program says so itself — and an agent
   * inside a covey thread reads its own id from `COVEY_THREAD_ID`.
   */
  parentThreadId?: ThreadId;
  /**
   * The thread that started this one, on *another* machine of the fleet
   * (#306). The covey chat sets it when it makes a thread with `covey admin
   * --on`. The daemon keeps it only when `machineId` is a peer it knows and
   * not itself, so a pointer it cannot use never exists. The sidebar does not
   * read it: it nests only by `parentThreadId`. A request of this thread goes
   * to that supervisor through `ask.relay`, which the daemon of this thread
   * sends to the daemon of the supervisor.
   */
  remoteParent?: {
    machineId: MachineId;
    threadId: ThreadId;
    /** The supervisor is the covey chat, whose reach is every fleet, so the relay may cross the line. */
    everyFleet?: true;
  };
}

export type TitleSource = "user" | "auto" | "creator";

export interface Thread {
  id: ThreadId;
  projectId: ProjectId;
  title: string;
  /**
   * True while the title is the daemon's, not the user's: it starts as the
   * first line of the first message and is replaced by a generated one. A
   * rename clears it, so nothing overwrites a title the user typed.
   * Absent on threads created before auto-titling existed.
   */
  titleAuto?: boolean;
  /**
   * Who named the thread, which decides who may name it again (#51):
   *
   * - `user`: a person typed it with `thread.rename`. Nothing renames it.
   * - `auto`: the daemon took it from the first message.
   * - `creator`: a program supplied it — at `thread.create`, or the daemon
   *   from the issue the thread took. Nobody typed it, so a later issue
   *   replaces it, but the first message does not.
   *
   * Absent on a thread created before this existed; `titleSourceOf` in the
   * daemon reads `titleAuto` then, so such a thread keeps the rules it had.
   */
  titleSource?: TitleSource;
  /**
   * Who asked for this thread. Absent on every thread created before this
   * existed, and on a thread whose creator named no client — the same rule
   * `titleAuto` follows, so an old thread keeps working and paints as it did.
   */
  origin?: ThreadOrigin;
  provider: ProviderName;
  /**
   * The ACP agent this thread runs (#250), an `AcpAgentInfo.id`, when
   * `provider` is `acp`. Absent on every Claude thread. It is fixed when the
   * thread is made: a conversation cannot move from one agent to another.
   */
  agent?: string;
  /** SDK session id — minted client-side before the first turn. */
  sessionId: string;
  /**
   * The model the reader chose for this thread alone, or `null` to take the
   * project's, then the machine's, then Claude Code's own. Read it through
   * `threadModel`, which says which of those decided.
   */
  model: string | null;
  /**
   * The mode in force. Until the user picks one explicitly this mirrors what
   * the CLI resolved from the user's own settings (`permissions.defaultMode`),
   * rather than covey imposing a default of its own.
   */
  permissionMode: PermissionMode;
  /**
   * True once the user has chosen a mode for this thread. While false the
   * daemon omits `permissionMode` when starting the session, so the user's
   * settings apply exactly as they would in the CLI.
   */
  permissionModeExplicit?: boolean;
  /**
   * True when the daemon forwards incremental text for this thread: the
   * assistant and thinking rows grow token by token instead of landing whole.
   * Absent on threads created before the switch existed, which reads as off.
   *
   * The wire contract does not change with it. A growing item is re-sent whole
   * under the same id, exactly as a finished one is; there is no delta channel.
   */
  streaming?: boolean;
  branch: string | null;
  worktreePath: string | null;
  status: SessionStatus;
  lastError: string | null;
  pendingApprovals: number;
  /**
   * How many requests of this thread wait on its supervisor and not on the
   * reader (#54). `pendingApprovals` leaves these out, so the row is quiet.
   * Absent reads as 0.
   */
  routedAsks?: number;
  /** Turns waiting behind the running one. */
  queuedTurns: number;
  latestTurn: LatestTurn | null;
  lastMessageAt: string | null;
  archivedAt: string | null;
  pinnedAt: string | null;
  /** Set when the thread has been moved elsewhere; kept as a tombstone. */
  movedTo: { machineId: MachineId; threadId: ThreadId } | null;
  /**
   * Set on a thread that this machine continued from its copy, while the
   * machine that held the conversation was away. Absent on every other thread.
   */
  continuedFrom?: ContinuedFrom | null;
  /**
   * The loop of issue #94: the issue this thread took, the pull request it
   * opened, and the watch that turns what GitHub says about it into turns.
   * All three travel with the thread, so a restart or a move keeps the link.
   * Absent on a thread that took no issue and opened no pull request.
   */
  issue?: ThreadIssue | null;
  pullRequest?: ThreadPullRequest | null;
  watch?: PullRequestWatch | null;
  /**
   * The timer this thread set on itself, or absent when none runs. The
   * daemon that holds the thread fires it, so a restart resumes it from the
   * row and nothing is re-armed. Absent on every thread written before timers
   * existed, which reads as no timer.
   */
  timer?: ThreadTimer | null;
  /**
   * What the supervisor of this thread last heard of it, and how often it
   * hears. The daemon that holds this thread keeps it. Absent on a thread that
   * no thread spawned, and on a supervised one until the first watch tick.
   */
  checkIn?: ThreadCheckIn | null;
  /**
   * The usage limit this thread's work is waiting on, or absent when none.
   *
   * A turn that died because the account ran out of its plan's usage is not a
   * turn that failed: nothing is wrong with the work, and the one thing that
   * mends it is time. So the daemon holds the work here and sends it again
   * when the limit resets. It lives on the row, as the timer does, so an hour
   * switched off loses nothing.
   */
  usageLimit?: ThreadUsageLimit | null;
  /**
   * The commands of the processes that covey stopped when it archived this
   * thread, or absent when it stopped none. The daemon tells the agent about
   * them at the head of the next turn and then clears the list, because the
   * model never reads the note that the reader sees.
   */
  stoppedProcesses?: string[] | null;
  /**
   * Set on a review thread: the pull request it reviews, and the thread that
   * asked. Absent on every other thread, and on every thread written before
   * the automated review existed.
   */
  reviewOf?: ThreadReview | null;
  /**
   * True when no client paints this thread unless the reader asks to see what
   * is hidden. The daemon sets it on a review thread: a reviewer is machinery
   * the reader did not ask for, and a sidebar that grew a second row per pull
   * request would make covey's own work look like the reader's.
   *
   * `threadIsHidden` is the one place that reads it, because hiding has an
   * escape hatch that a plain `if (t.hidden)` would miss.
   */
  hidden?: boolean;
  /**
   * The names of the secrets this thread sets for itself, sorted, and never a
   * value (#126). A name here hides the project's name of the same spelling.
   * Absent on a thread written before secrets existed.
   */
  secretKeys?: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Where a continued thread came from. The daemon that holds it tells the
 * machine it came from as soon as that machine answers (`copy.settle`), and
 * writes down what became of the first copy.
 */
export interface ContinuedFrom {
  machineId: MachineId;
  machineName: string;
  threadId: ThreadId;
  /** The highest item `seq` in the copy. A later item over there is one this thread does not have. */
  seq: number;
  /** A turn ran when the copy was made, so its end may be missing here. */
  running?: boolean;
  /**
   * Absent until the other machine answered. `moved`: it put its own away.
   * `diverged`: it went on with the conversation too, so both stay. `gone`: it
   * had already given the conversation to another machine, or deleted it, so
   * this thread does not take its watch over.
   */
  settled?: "moved" | "diverged" | "gone";
  /** The watch ran over there. This machine takes it over when the first copy is put away. */
  resumeWatch?: boolean;
  /** Said to the agent at the head of its turns until one answers, then `null`. */
  preface?: string | null;
}

/**
 * True while the thread owes the reader something or is at work: a turn in
 * flight, a session that starts, or an approval or a question on screen. The
 * sidebar dot, the spinner and the phone's list all read this one function,
 * so no two of them can disagree about a thread.
 */
export function threadIsBusy(t: Thread): boolean {
  if (t.pendingApprovals > 0) return true;
  if (t.latestTurn?.state === "running") return true;
  return t.status === "running" || t.status === "starting" || t.status === "waiting";
}

/**
 * True when a thread has stopped needing to work and started needing a person:
 * it failed, or it is blocked on an approval or an answer.
 *
 * The attention rule of #49, and the one copy of it. A fold may hide a row, and
 * `hidden` may take one off the screen altogether, but neither may hide this:
 * nobody else is watching a thread that failed, and a thread asking for an
 * approval deadlocks in silence when the reader cannot see it.
 */
export function threadNeedsPerson(t: Thread): boolean {
  // A turn that stopped on a usage limit is the one failure covey mends by
  // itself. The row carries the error and the reason, and covey sends the work
  // again when the limit resets, so there is nothing here for a person to do —
  // and a bell every five hours for a thread that is only waiting is what this
  // whole feature exists to stop.
  if (threadOnLimit(t)) return false;
  return t.status === "error" || (t.status === "waiting" && !threadAwaitsSupervisor(t)) || t.pendingApprovals > 0;
}

/**
 * True when a thread is stopped on a request that its supervisor holds and the
 * reader does not (#54). A request the supervisor let go to the reader counts
 * in `pendingApprovals`, so this is false for it.
 */
export function threadAwaitsSupervisor(t: Thread): boolean {
  return (t.routedAsks ?? 0) > 0 && t.pendingApprovals === 0;
}

/**
 * The status that a client paints for a thread. A request for the reader
 * makes it `waiting`. A request that the supervisor holds makes it `running`,
 * because the reader has nothing to do (#54). Every dot, label and count reads
 * this function, so that no client calls a quiet row loud.
 */
export function threadShownStatus(t: Thread): SessionStatus {
  if (t.pendingApprovals > 0) return "waiting";
  if (t.status === "waiting" && threadAwaitsSupervisor(t)) return "running";
  return t.status;
}

/**
 * True when a client should leave this thread off the screen.
 *
 * `showHidden` is the reader's own switch — a device preference like the theme,
 * carried in no command and heard by no daemon. The third term is the whole
 * safety of the feature: a hidden thread that needs a person is never hidden.
 * A review thread in a strict permission mode asks for an approval, and an
 * approval nobody can see is a thread that waits for ever.
 */
export function threadIsHidden(t: Thread, showHidden = false): boolean {
  return !!t.hidden && !showHidden && !threadNeedsPerson(t);
}

/**
 * How many automated reviewers are still working on this thread's change.
 *
 * A reviewer that asked for changes counts: it is waiting on the author, and
 * the loop is as live as when it was reading. A reviewer that signed off or was
 * dropped does not. The sidebar paints this so a thread sitting still with a
 * pull request open does not read as stalled — it is being reviewed, which is
 * the one thing the reader cannot otherwise see once the reviewers are hidden.
 */
export function threadReviewing(t: Thread): number {
  const review = t.watch?.review;
  if (!review || review.required <= 0) return 0;
  return review.reviewers.filter((x) => x.state === "reviewing" || x.state === "changesRequested").length;
}

/**
 * True when a thread's own work is over and the next move is the reader's.
 *
 * The clients say this in their own way — a `✓` in the sidebar, a green dot on
 * the phone — and both mean one thing: the thread is yours again, so settle it,
 * ask for more, or leave it. So a turn that ended is not enough. Covey's own
 * reviewers read the change after the author stops, and the next turn comes
 * from them, not from the reader; a thread that said it was finished while a
 * review ran sent the reader to a thread with nothing to do in it. The mark of
 * the review (`threadReviewing`) is what the row carries instead.
 *
 * A timer is the same case under another name. A thread that set one
 * stopped its turn on purpose, with work still running somewhere else and
 * covey holding the only thing that will wake it. It is no more the reader's
 * again than a thread under review is.
 *
 * What a person has to act on is nearer than this and is asked first:
 * `threadNeedsPerson` holds an error and an approval, and a reviewer that is
 * blocked is painted whatever this says.
 */
export function threadIsFinished(t: Thread): boolean {
  return t.latestTurn?.state === "completed" && threadReviewing(t) === 0 && !threadOnTimer(t) && !threadOnLimit(t);
}

/**
 * The shortest and the longest a timer may run.
 *
 * A minute at the bottom, because anything less is a `sleep` in the turn the
 * agent is already running and costs a whole session to say nothing. Six hours
 * at the top, because a timer is covey waking an agent and not a cron: work
 * that needs a longer wait needs a person to come back to it.
 */
export const TIMER_MIN_MS = 60_000;
export const TIMER_MAX_MS = 6 * 3_600_000;

/**
 * How long the reader's yes to a move of the covey chat stays good (#270). It
 * covers the wait for the chat's turn to end (30 minutes at most) and the copy.
 */
export const CHAT_MOVE_TOKEN_MS = 45 * 60_000;

/**
 * The timer a thread set on itself.
 *
 * An agent that starts work it cannot watch — a build, a deploy, a test run on
 * another machine — has to be woken to look at it again, and the ways it had
 * of arranging that were all guesses: a watcher on the wrong process, a poll
 * inside the turn that burns the turn, or a background task whose end is not
 * the end of the work. So it asks covey instead: one time, one line saying
 * what it waits for, and a turn when the time is up.
 *
 * One timer per thread. A second `thread.timer` replaces the first, because a
 * thread waiting on two things at once is waiting on the later of them and
 * there is nothing a reader could read in a list of them.
 */
export interface ThreadTimer {
  /**
   * What the thread said it waits for, in one line, or null when it said
   * nothing. It is for the reader: the row says a timer runs, and this says
   * why, which is the difference between a thread that is stuck and a thread
   * that is waiting on a deploy.
   */
  note: string | null;
  /**
   * How long the timer was set for, in milliseconds.
   *
   * A length and never an interval. A timer fires once, which is the rule the
   * whole feature rests on, and a name that read as "every ten minutes" would
   * quietly say the opposite of it.
   */
  lengthMs: number;
  setAt: string;
  dueAt: string;
  /**
   * When covey fired it, or null while it waits.
   *
   * A fired timer stays on the row rather than going. It is what lets the next
   * timer say how many there have been in a row, and what lets `covey timer`
   * answer "the last one fired four minutes ago" instead of "there is no
   * timer" to an agent that is reading the turn the timer sent it.
   */
  firedAt: string | null;
  /**
   * How many timers this thread has set in an unbroken chain. Each timer set
   * while the row still holds the one before it adds one; `covey timer stop`
   * and `/clear` break the chain.
   *
   * Covey bounds nothing by it — a four-hour build is a four-hour build — but
   * the turn it sends names the count, so an agent that has waited eleven
   * times in a row for work that was never going to finish can see that it
   * has.
   */
  round: number;
}

/** How often a supervisor hears of a member that still works, until somebody chooses. */
export const CHECK_IN_DEFAULT_MS = 15 * 60_000;
/** The shortest and the longest interval. Work that runs for days takes `done`. */
export const CHECK_IN_MIN_MS = 60_000;
export const CHECK_IN_MAX_MS = 24 * 3_600_000;

/**
 * How often a supervisor hears of a member: at an interval in milliseconds
 * while it works, or `done` for its end alone. The end reaches the supervisor
 * at once with either. `null` turns the check-ins off.
 */
export type CheckInEvery = number | "done" | null;

/**
 * The check-in of a spawned thread with the thread that spawned it.
 *
 * A supervisor that starts a thread and ends its turn is woken by nothing but
 * a message, so before this it never learned that the work was done, had
 * failed or stood still. Covey sends it a `covey check-in:` turn: at once when
 * the member finishes, fails or merges, and at each interval while it works.
 */
export interface ThreadCheckIn {
  /** How often. The supervisor chooses it when it makes the thread, or later. */
  every: CheckInEvery;
  /** When the supervisor last heard of this thread, ISO 8601. */
  at: string;
  /** What it heard: `memberKey` of the thread then. The same key is no news. */
  key: string;
}

/** What a member is doing, as its supervisor reads it. */
export type MemberState = "working" | "finished" | "failed" | "merged" | "closed" | "paused";

/**
 * One member in a `covey check-in:` turn. These are fields and not a text: the
 * daemon of the supervisor writes the turn, as it does for `ask.relay`.
 */
export interface MemberReport {
  threadId: ThreadId;
  title: string;
  state: MemberState;
  /** Why it is paused or what failed, in one line. */
  detail?: string;
  /** How long the running turn has run, in milliseconds. */
  runningMs?: number;
  /** Tool calls since the last check-in. */
  calls: number;
  /** Nothing was written since the last check-in, although it works. */
  still?: true;
  /** The last tool call, in one line. */
  doing?: string;
  /** The end of the last thing it said. */
  said?: string;
  pullRequest?: { number: number; url: string };
}

/** `checkIn.relay`: the reports of the members on one machine, for their supervisor on another one. */
export interface CheckInRelay {
  to: ThreadId;
  from: { machineId: MachineId; machineName: string };
  /** A member finished, failed or merged, so the reader may want to hear of the reply. */
  news: boolean;
  reports: MemberReport[];
}

/**
 * True when this thread is waiting on a timer and nothing else.
 *
 * The one copy of the decision every client paints: the TUI dims the row, the
 * page and the app take the green dot off it, and all three say so beside the
 * title. A thread that is *working* carries no such mark however its timer
 * stands — the timer is cleared when it fires, so this is near enough always
 * an idle thread, and the test is here rather than at three call sites so that
 * the one exception reads the same everywhere.
 */
export function threadOnTimer(t: Thread): boolean {
  return !!t.timer && !t.timer.firedAt && !t.archivedAt && !threadIsBusy(t);
}

/**
 * The usage limit a thread's work waits on, and the work it waits with.
 *
 * An account on a plan has a window of usage, and a turn that reaches the end
 * of one dies where it stands: `You've hit your session limit · resets 12:10am
 * (UTC)`. Nothing about that is a fault of the work. Until this, the thread
 * stopped there with an error on its row, and the reader had to come back
 * hours later and type the message again — on every thread that had been
 * running, because one account is one limit and a machine of ten threads hits
 * it ten times in a minute.
 *
 * So covey holds the work instead. The daemon that holds the thread reads when
 * the limit resets, waits for it, and sends the turn again, exactly as the
 * timer sends one and for the same reason: covey is the only thing that will
 * wake the thread, and a person is not it.
 */
export interface ThreadUsageLimit {
  /**
   * The sentence Claude Code gave for the refusal, as the reader saw it in the
   * transcript. It is the only place the *kind* of limit is written down —
   * covey reads a time out of it and nothing else — and a reader who meets a
   * row waiting until Friday wants to read that it is the weekly one.
   */
  message: string;
  /**
   * The turn covey sends again when the limit resets, or null when it has
   * nothing to send. A turn that had already written something is carried on
   * from where it stopped; one that died before its first word is sent again
   * whole.
   */
  turnId: string | null;
  setAt: string;
  /** When covey tries again. */
  dueAt: string;
  /**
   * When the limit resets, read out of the message, or null when covey could
   * not read one and is backing off instead.
   *
   * The two are told apart on purpose. A time covey read is a fact a client
   * can paint as a clock (`limitResetLabel`), and a time covey guessed is not,
   * so the row says the wait alone and the note says it could not read one.
   *
   * It is an instant and never the words Claude Code wrote, which is what lets
   * each client paint it **in its own zone**. The refusal names the daemon's
   * zone — `resets 3:50am (UTC)` from a server — and the reader is very often
   * on a phone somewhere else, so a clock copied out of the message is a sum
   * they have to do. The daemon's note names no clock for the same reason: it
   * is written once, on one machine, and read somewhere else.
   */
  resetsAt: string | null;
  /**
   * When covey sent the work again, or null while it waits. A fired record
   * stays on the row until a turn answers, as a fired timer does, so the next
   * wait can count the chain.
   */
  firedAt: string | null;
  /**
   * How many times in a row covey has waited for this limit. A turn that
   * answers clears the record and breaks the chain.
   *
   * Covey bounds the chain, unlike a timer's: a limit that is still refusing
   * work after several waits is not one more wait away from clearing, and a
   * thread that tried for ever would be a thread nobody was told about.
   */
  round: number;
}

/**
 * True when this thread is waiting on a usage limit and nothing else.
 *
 * The one copy of the decision every client paints, as `threadOnTimer` is. It
 * is also what keeps the failed turn from ringing a bell: the thread is not
 * the reader's again (`threadIsFinished`) and does not need them
 * (`threadNeedsPerson`), because covey is coming back to it.
 */
export function threadOnLimit(t: Thread): boolean {
  const limit = t.usageLimit;
  return !!limit && !limit.firedAt && !t.archivedAt && !threadIsBusy(t);
}

/** The issue a thread took. The number is the link; the rest is for the reader. */
export interface ThreadIssue {
  number: number;
  title: string | null;
  url: string | null;
  takenAt: string;
}

/**
 * One file to put on a pull request as a user attachment (#105): a video or
 * an image GitHub renders inline. The path is on the daemon's machine; the
 * command that asks runs there, over loopback. The daemon keeps a copy in
 * the thread's attachment store and puts the URL in the body.
 */
export interface PullRequestAttachment {
  /** The name GitHub shows. A `{{attach:NAME}}` in the body names it. */
  name: string;
  /** Absolute path on the daemon's machine. */
  path: string;
}

/** The pull request a thread opened through covey, or handed to covey to watch. */
export interface ThreadPullRequest {
  number: number;
  url: string;
  /** The branch the pull request merges from: the thread's own. */
  branch: string;
  /** The branch it merges into. */
  base: string;
  openedAt: string;
}

/**
 * Where one automated reviewer stands.
 *  - `reviewing` — the review thread is at work, or waiting for a push.
 *  - `signedOff` — it is satisfied. Covey archives the thread with the verdict.
 *  - `changesRequested` — it asked the author for changes, and waits for them.
 *  - `dropped` — the review ended with no verdict: somebody archived or
 *    deleted the thread, or its own watch ran out of rounds. A dropped
 *    reviewer can never sign off, so the author hears about it and a person
 *    decides whether to ask for another one.
 */
export type ReviewerState = "reviewing" | "signedOff" | "changesRequested" | "dropped";

/** One review thread, as the author's watch records it. */
export interface ReviewerRecord {
  /** The review thread. The sidebar paints it under the author's thread. */
  threadId: ThreadId;
  /** Which reviewer of the set this is, from 1, so a brief can name itself. */
  index: number;
  state: ReviewerState;
  /** The reviewer's last word, one line, for a reader. Null until it speaks. */
  note: string | null;
  startedAt: string;
  /** When it signed off, asked for changes, or was dropped. Null while it reviews. */
  decidedAt: string | null;
}

/**
 * The automated review a pull request needs before covey calls it done.
 *
 * This is covey's own record and never GitHub's. A review thread runs under
 * the same `gh` login as the thread that opened the pull request, and GitHub
 * refuses an approval on your own pull request. So the reviewer's *words* go
 * on the pull request as a comment, where a person reads them beside the
 * change, and the *verdict* lives here, where `mergeReadiness` reads it.
 */
export interface ReviewRequirement {
  /** How many sign-offs the pull request needs. One unless the caller asked for more. */
  required: number;
  /** One per review thread the daemon started, in the order it started them. */
  reviewers: ReviewerRecord[];
}

/**
 * The review requirement in five numbers.
 *
 * Pure, and the one place that counts them: the merge gate, the agent's
 * `covey pr status` and every client read this, so no two of them can
 * disagree about whether a pull request has been reviewed.
 */
export function reviewStanding(review: ReviewRequirement | null | undefined): {
  required: number; signedOff: number; asking: number; dropped: number; waiting: number;
} {
  const rs = review?.reviewers ?? [];
  const count = (s: ReviewerState) => rs.filter((r) => r.state === s).length;
  return {
    required: review?.required ?? 0,
    signedOff: count("signedOff"),
    asking: count("changesRequested"),
    dropped: count("dropped"),
    waiting: count("reviewing"),
  };
}

/**
 * True when the review is done with: enough reviewers have signed off, and
 * none of them is still asking for changes. A requirement of zero — the
 * `--no-review` case, and every pull request opened before this existed — is
 * satisfied by definition.
 */
export function reviewSatisfied(review: ReviewRequirement | null | undefined): boolean {
  if (!review || review.required <= 0) return true;
  const s = reviewStanding(review);
  return s.asking === 0 && s.signedOff >= s.required;
}

/**
 * The pull request a thread reviews on another thread's behalf.
 *
 * It sits on the review thread's row, so a restart reads it back and the
 * reviewer knows what it is for without asking. The author's own record of
 * the same edge is `PullRequestWatch.review`; this is the back-pointer, and
 * `ThreadOrigin.parentThreadId` is what makes the sidebar paint the nesting.
 */
export interface ThreadReview {
  /** The thread that opened the pull request and asked for the review. */
  authorThreadId: ThreadId;
  number: number;
  url: string;
  /** The branch under review, and the branch it merges into. */
  branch: string;
  base: string;
  /** Which reviewer of the set this is, from 1, and how many there are. */
  index: number;
  of: number;
  startedAt: string;
}

/**
 * Which side of the review one watch sits on.
 *  - `author` — the thread that opened the pull request. It owns the build, so
 *    a checks verdict, a conflict and the merge are its news.
 *  - `reviewer` — a review thread. It owns the code, so a push to the branch
 *    is its news and it never merges. The checks are not its business: the
 *    author is already fixing them, and a reviewer woken by a red build would
 *    spend a round on somebody else's work.
 *
 * Absent reads as `author`, which is every watch written before this existed.
 */
export type WatchRole = "author" | "reviewer";

/**
 * Where a watch stands.
 *  - `watching` — the daemon polls the pull request.
 *  - `merged`, `closed` — the pull request reached that state; the loop is over.
 *  - `blocked` — the loop could not finish, and a person has to look. The
 *    reason says why: the rounds ran out, or the watch ran too long.
 *  - `dropped` — the thread was archived, deleted, moved, or asked to stop.
 */
export type WatchState = "watching" | "merged" | "closed" | "blocked" | "dropped";

/**
 * The daemon's record of one pull request watch.
 *
 * Every field here is what a restart needs: the cursor says what the thread
 * has heard, the counts say how much budget is left, and the times drive the
 * back-off. The daemon that holds the branch polls; nothing else does.
 */
/**
 * Who merges when the pull request is ready.
 *  - `manual` — a person merges, on GitHub or through the run panel, and the
 *    watch reports it. The default: green is not an acceptance.
 *  - `auto` — the daemon merges once the checks pass against the current
 *    base head, the branch is mergeable, and no review asks for changes.
 *    Never under a running turn. For "fix this, then merge when you're done".
 */
export type MergePolicy = "manual" | "auto";
export type MergeMethod = "merge" | "squash" | "rebase";

export interface PullRequestWatch {
  number: number;
  state: WatchState;
  /** Why the watch ended, in one sentence. Null while it runs. */
  reason: string | null;
  merge: MergePolicy;
  mergeMethod: MergeMethod;
  /** Which side of the review this watch is. Absent reads as `author`. */
  role?: WatchRole;
  /**
   * The automated review this pull request needs, on an `author` watch. Absent
   * or a `required` of zero means no review is asked for, and the pull request
   * is ready as soon as GitHub says so. A `reviewer` watch carries none: the
   * review it belongs to is on the author's row, and `Thread.reviewOf` is the
   * link back.
   */
  review?: ReviewRequirement | null;
  /**
   * Turns this watch sent that asked for more work: a failing check, a merge
   * conflict, or a review that asked for changes. A turn that only reports
   * news costs no round, and neither does a base branch that moved: `behind`
   * and the stale pass it is a sibling of are the base's news, not the
   * change's, and on a repository several threads land on they fire every few
   * minutes through no fault of the branch.
   */
  rounds: number;
  maxRounds: number;
  /**
   * When the rounds ran out and covey stopped waking this thread for work.
   *
   * The budget bounds the work covey asks a thread for. It never bounded the
   * watch, and ending the watch with it was the fault of #199: three rounds
   * went on a base that moved, the watch ended, and the pull request then sat
   * approved with six green checks and nobody left to merge it. So an `author`
   * watch whose budget is spent goes on polling. What asks for work becomes a
   * note a person reads; a review that signs off, a checks verdict with
   * nothing to fix and the merge itself still arrive as turns, and an `auto`
   * watch still merges.
   *
   * A `reviewer` watch is the one exception and still ends: a review that may
   * not read another push can never sign off, and the author would wait for a
   * verdict that is not coming.
   *
   * Null or absent while the budget holds.
   */
  spentAt?: string | null;
  /** Polls in a row that found nothing new. The back-off grows with it. */
  quiet: number;
  cursor: WatchCursor;
  startedAt: string;
  polledAt: string | null;
  endedAt: string | null;
  /** What the last poll could not read. Cleared by the next poll that can. */
  error: string | null;
  /**
   * Whether the pull request could be merged, as of the last poll (#172).
   *
   * The daemon's own gate, not a guess: it is `mergeReadiness`, the same
   * function that decides whether an `auto` watch may merge, so a client that
   * says "ready to merge" is saying exactly what covey would act on. It is
   * computed under either policy — a `manual` watch is the one that most wants
   * it, because telling a person the branch is ready is its whole purpose.
   *
   * Absent until the first poll, and on a daemon older than the field. A client
   * with no readiness says the pull request is open and nothing more: telling a
   * reader "ready" about a branch with a red check is the one thing this must
   * never do.
   */
  readiness?: { ready: true } | { ready: false; why: string };
}

/**
 * Why a pull request will not merge, apart from its checks. The daemon works it
 * out (`mergeBlock`); the protocol names it because the watch cursor stores it.
 * `conflict` and `behind` are the agent's own work; `draft`, `changes`, `review`
 * and `blocked` wait for a person.
 *
 * `unreviewed` is the one refusal that is covey's own and not GitHub's: the
 * automated review has not signed off. It waits for a machine rather than for a
 * person, and `blockLead` is why the sentence says so — "GitHub will not merge
 * this" would send the agent looking for a branch rule that is not there.
 */
export type MergeBlockCode = "draft" | "conflict" | "behind" | "changes" | "review" | "blocked" | "unreviewed";

/**
 * What a watch has already delivered, so that nothing arrives twice. A retry,
 * a reconnect or a restart reads the cursor and goes on from it.
 */
export interface WatchCursor {
  /** The head commit the watch last saw, and when it first saw it. */
  head: { sha: string; seenAt: string } | null;
  /**
   * The checks verdict last delivered, and the head it was for. `stale` is
   * only read under the `auto` policy, where it stands between the thread
   * and its merge.
   *
   * `block` is why GitHub would still refuse the merge, and it is part of the
   * key rather than a note beside it: the base branch moves under a pass the
   * thread has already heard, and a pull request that turns green and then
   * out of date has to be told twice. Absent on a daemon older than the
   * field, which reads as no block.
   */
  checks: { head: string; ci: "passing" | "failing" | "absent" | "stale"; block?: MergeBlockCode | null } | null;
  /** The head a merge conflict was last reported for. */
  conflict: string | null;
  /** The head the daemon last tried, and failed, to merge. One try per head. */
  mergeTried: string | null;
  /**
   * The head whose merge a running turn is holding. The hold is one row in the
   * journal when it starts and the merge is one when it ends, and the polls
   * between them write none.
   */
  mergeHeld?: string | null;
  /** Review ids already delivered. */
  reviews: string[];
  /** Comment ids already delivered, conversation and line comments alike. */
  comments: string[];
  /**
   * The URLs of the comments this thread wrote itself, which are never news to
   * it. A thread that hears its own comment answers itself, and the author and
   * its reviewers all write from one GitHub account, so no author login can
   * tell them apart.
   *
   * This is the second half of that guard and not the first. The signature
   * covey writes into every comment it posts is the first
   * (`daemon/src/integrate/sign.ts`): it travels on the comment, so it holds
   * for a watch stopped and started again, for a comment written before the
   * watch, and for a comment GitHub lists with no URL at all — which is what
   * this list cannot cover, since the URL is its only key. It stays because a
   * comment covey posted before it signed them carries no signature.
   *
   * Absent on a cursor written before this existed, which reads as empty.
   */
  posted?: string[];
}

export interface LatestTurn {
  turnId: TurnId;
  state: "running" | "interrupted" | "completed" | "error";
  startedAt: string;
  completedAt: string | null;
  /**
   * The turn is work no message asked for (#156). A background task reports,
   * the CLI hands the notification to the agent, and the agent reads files,
   * runs commands and writes prose with no turn in flight. covey opens a turn
   * for that work, so the thread does not read idle while the agent writes and
   * the tokens are accounted; this mark is what lets a client say why a thread
   * nobody wrote to is busy. Absent on every turn a message started.
   *
   * Such a turn carries no `diff`: it has no checkpoint, because the work had
   * already begun when covey saw the first line of it.
   */
  unprompted?: boolean;
  /**
   * Who started the turn, when that changes who hears of its end.
   *  - `checkIn`: covey told this thread that the threads it spawned still
   *    work. Its end is no news to the reader or to its own supervisor. The
   *    daemon drops the mark when the reply ends with a question.
   *  - `reader`: the reader wrote to a spawned thread. They hold the answer, so
   *    the supervisor hears of it at the next interval and not at once.
   */
  by?: "checkIn" | "reader";
  /** This turn's estimated cost. See `TokenCounts.estimatedCostUsd`. */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Everything this turn spent, cache figures and per-model split included. */
  usage?: TurnUsage;
  /** Working-tree change summary for this turn (git repos only). */
  diff?: TurnDiffSummary;
}

// ---------------------------------------------------------------------------
// Usage (tokens and estimated cost)
// ---------------------------------------------------------------------------

/**
 * What a turn, or a set of turns, spent.
 *
 * The SDK reports cumulative counters for the whole session, so the daemon
 * differences them per turn before it stores a row. Every figure here is
 * therefore the delta for that turn alone, and the figures add up.
 */
export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  /** Tokens written into the prompt cache. */
  cacheCreationInputTokens: number;
  /** Tokens read back from the prompt cache. On a long thread this dominates
   *  the input count, so a total that leaves it out is wrong. */
  cacheReadInputTokens: number;
  /**
   * The SDK's own estimate at list prices. On a subscription plan this is not
   * money charged. Always label it "estimated" in an interface.
   */
  estimatedCostUsd: number;
}

/** One model's share of a turn. */
export interface ModelCounts extends TokenCounts {
  model: string;
}

/** A turn's totals, plus the split by model — a turn can change model part
 *  way, and a subagent may run on another one. */
export interface TurnUsage extends TokenCounts {
  byModel: ModelCounts[];
}

/** One finished turn, as the daemon stores it. */
export interface TurnRecord extends TokenCounts {
  threadId: ThreadId;
  turnId: TurnId;
  projectId: ProjectId;
  startedAt: string;
  endedAt: string;
  state: "completed" | "error" | "interrupted";
  /** The model that did most of the work, for a one-line label. */
  model: string | null;
  byModel: ModelCounts[];
}

/** What a usage total is broken down by. */
export type UsageGroupBy = "thread" | "project" | "model" | "machine";

export interface UsageTotals extends TokenCounts {
  /** Turns that carried figures, not turns started. */
  turns: number;
}

export interface UsageGroup extends UsageTotals {
  /** Thread id, project id, model id, or the machine id. */
  key: string;
  label: string;
}

/**
 * One machine's answer. The TUI cannot read a database on another machine, so
 * it asks every machine the same question and adds the answers up.
 */
export interface UsageReport {
  machineId: MachineId;
  machineName: string;
  /** The window asked for, echoed back. `null` = open ended. */
  since: string | null;
  until: string | null;
  groupBy: UsageGroupBy;
  total: UsageTotals;
  groups: UsageGroup[];
}

/** Window and grouping for `usage.report`. Both bounds are ISO instants; the
 *  client owns the clock, so every machine answers about the same period. */
export interface UsageQuery {
  /** Inclusive lower bound on the turn's end time. */
  since?: string | null;
  /** Exclusive upper bound. */
  until?: string | null;
  groupBy?: UsageGroupBy;
}

export interface TurnDiffSummary {
  files: { path: string; additions: number; deletions: number; status: "A" | "M" | "D" | "R" }[];
  additions: number;
  deletions: number;
  /** Set when the diff could not be computed (e.g. not a git repo). */
  unavailable?: string;
}

export interface TurnDiff extends TurnDiffSummary {
  turnId: TurnId;
  /** Unified patch text. Empty when there are no changes. */
  patch: string;
}

/**
 * A timeline item. Everything in the transcript is an item; the item `kind`
 * decides how it renders. Streaming text updates re-send the same item id
 * with the accumulated text (no delta channel to reason about).
 */
export type TimelineItem =
  | UserMessageItem
  | AssistantMessageItem
  | ThinkingItem
  | ToolCallItem
  | ApprovalItem
  | QuestionItem
  | SystemNoteItem
  | ErrorItem
  | ShellRunItem;

interface ItemBase {
  id: ItemId;
  threadId: ThreadId;
  turnId: TurnId | null;
  seq: number;
  createdAt: string;
  updatedAt: string;
  /**
   * The activity chain this item belongs to, as the id of the chain's first
   * item (#149). A chain is the run of tool calls and thoughts the agent made
   * between two things it said, and a client folds one into a single row.
   *
   * The daemon writes it in `persistItem`, the one funnel every item goes
   * through. Prose, a question and an approval never carry one: they close the
   * chain that was open, and a reader must not lose them to a fold. An item
   * written before this field existed carries none, so an old transcript
   * replays as a flat list.
   */
  groupId?: ItemId;
  /**
   * One sentence naming what the chain was for, carried on the chain's first
   * item — the one whose `groupId` is its own id — and on no other.
   *
   * A derived sentence lands the moment the chain closes and a model's replaces
   * it a few seconds later, exactly as a thread title works. Only the tool
   * calls feed it; see `activity.ts`.
   */
  groupSummary?: string;
}

/**
 * How much of the transcript a client paints before anybody taps a row (#149).
 *
 * This is a preference of the device rather than of the machine — a phone reads
 * a thread at `compact` while the laptop that runs the same thread reads it at
 * `full` — so it travels in no command and no event. The TUI keeps it in
 * `config.json` and the web client in `localStorage`.
 *
 * - `minimal`: chain rows, and the first and last thing the agent said in a turn.
 * - `compact`: chain rows, and everything the agent said.
 * - `steps`: every item on a row of its own, folded.
 * - `full`: every item, open.
 */
export type Lod = "minimal" | "compact" | "steps" | "full";

/**
 * A chain shorter than this is never folded: the row that hid it would be no
 * shorter than the row it hid, and the daemon does not pay a model to name it.
 * The daemon and both clients read the same number, or one would fold a chain
 * the other left unnamed.
 */
export const MIN_CHAIN = 2;

/** The levels from least detail to most, which is the order `ctrl+o` cycles. */
export const LOD_ORDER: Lod[] = ["minimal", "compact", "steps", "full"];

/** What covey reads a thread at until somebody says otherwise. */
export const DEFAULT_LOD: Lod = "compact";

/** The name and the one-line description of each level, for a chooser. */
export const LOD_LABEL: Record<Lod, { label: string; hint: string }> = {
  minimal: { label: "Minimal", hint: "one row for each run of tool calls, and only the first and last thing the agent said" },
  compact: { label: "Compact", hint: "one row for each run of tool calls, and everything the agent said" },
  steps: { label: "Steps", hint: "every tool call and every thought on a row of its own" },
  full: { label: "Full", hint: "every tool call open, with what went in and what came back" },
};

/** `raw` when it names a level, else null. For a stored value of unknown age. */
export function asLod(raw: unknown): Lod | null {
  return typeof raw === "string" && (LOD_ORDER as string[]).includes(raw) ? (raw as Lod) : null;
}

export interface UserMessageItem extends ItemBase {
  kind: "user";
  text: string;
  attachments: Attachment[];
  /** True while waiting behind a running turn. */
  queued?: boolean;
  /**
   * True for a message handed straight to the turn that was already running:
   * it carries that turn's `turnId` and the agent folds it in at its next tool
   * boundary rather than after the turn ends. Cleared when the turn finishes.
   */
  folded?: boolean;
  /**
   * True for a message covey wrote rather than the reader: the news from a
   * watched pull request, the line that restarts a turn after an
   * authentication failure.
   *
   * The agent reads it as any other message, because that is the whole point
   * of it — a turn resumes a session the engine released. A *reader* must be
   * able to tell the two apart at a glance, so a client paints it as its own
   * kind of block. A client older than this field simply shows it as a message
   * the reader did not write, which is what it did before.
   */
  system?: boolean;
}

export interface AssistantMessageItem extends ItemBase {
  kind: "assistant";
  text: string;
  streaming: boolean;
  model: string | null;
  /**
   * One sentence saying what this reply told the reader (#172).
   *
   * Written by a weak model when a turn ends, and only for the *last* thing the
   * agent said in that turn — the reply a person is meant to read. The ones in
   * the middle are steps, and summarising each would cost a query per message
   * to say what the next message says better.
   *
   * It exists for a screen too small for the reply itself: the cover screen of
   * a closed foldable shows this line and the reply is a tap away. Every other
   * client ignores it, and a client older than the field simply does not see it
   * — the same way `groupSummary` arrived.
   *
   * Absent until the query lands, and absent for good when
   * `COVEY_DIGEST_MODEL=off`. A screen that needs a line falls back to the
   * reply's own first sentence, which is what `replyLead` in `@covey/client`
   * is for.
   */
  summary?: string;
}

export interface ThinkingItem extends ItemBase {
  kind: "thinking";
  text: string;
  streaming: boolean;
}

export interface ToolCallItem extends ItemBase {
  kind: "tool";
  toolUseId: string;
  toolName: string;
  input: unknown;
  /** Short one-line human summary, e.g. `Read src/index.ts`. */
  summary: string;
  status: "running" | "completed" | "error" | "denied";
  output: string | null;
  isError: boolean;
  parentToolUseId: string | null;
  durationMs: number | null;
  /**
   * Set once the call left the foreground. `status` goes to `completed` at that
   * moment — the agent got a "running in the background" result and carried on —
   * so this is what says the work itself is still going.
   */
  background?: ToolBackground;
}

/** A tool call the agent is no longer blocked on. */
export interface ToolBackground {
  /** The CLI's task id, for a later `task_notification`. */
  taskId: string | null;
  state: "running" | "completed" | "failed" | "stopped";
  /** One-line result, once the task settles. */
  summary: string | null;
  /** File the CLI wrote the full output to, when it says. */
  outputFile?: string | null;
}

export interface ApprovalItem extends ItemBase {
  kind: "approval";
  requestId: string;
  toolUseId: string | null;
  toolName: string;
  input: unknown;
  summary: string;
  /** Rule suggestions from the SDK to offer "always allow". */
  suggestions: unknown[];
  status: "pending" | "allowed" | "denied" | "expired";
  decidedAt: string | null;
  /** Where the daemon sent this request first. Absent: it asks the reader. */
  route?: AskRoute;
  /**
   * The rest of what the act does, for a question covey asks itself (#331).
   * `summary` is then one plain line, and a client folds this under it with
   * the raw `input`: the reader heard why in the conversation before the
   * prompt, so the prompt says what and nothing more.
   */
  details?: string;
}

/**
 * Where a request of a spawned thread goes (#54). The daemon sends the
 * question or the approval to the thread that spawned this one
 * (`ThreadOrigin.parentThreadId`) and keeps the item on this thread, so the
 * reader can still answer it.
 *  - `supervisor`: the supervisor holds it. The row of this thread is quiet.
 *    A supervisor that does not answer gets one reminder (#310), and the
 *    request then waits on it with no time limit. Covey never asks the reader
 *    out of the blue for a thread they do not use.
 *  - `escalated`: the supervisor is gone (archived, moved or deleted), or covey
 *    could not send it the turn. The reader holds it, and `reason` says why.
 */
export interface AskRoute {
  to: ThreadId;
  state: "supervisor" | "escalated";
  /** When the daemon sent the request to the supervisor, ISO 8601. */
  at: string;
  /** Present when `state` is `escalated`. One sentence for the reader. */
  reason?: string;
  /** When covey sent the supervisor its one reminder, ISO 8601. */
  remindedAt?: string;
  /**
   * The supervisor's machine, when it is not this one (#306). Absent for a
   * supervisor on this daemon. `machineName` is that machine's name, for the
   * route line.
   */
  machineId?: MachineId;
  machineName?: string;
  /**
   * When the supervisor's daemon took the request, ISO 8601. Only a remote
   * route has it. Until it is set, the daemon of this thread tries again on
   * each watch tick, and the reminder clock starts here and not at `at`.
   */
  deliveredAt?: string;
  /**
   * Why the last try to reach the supervisor's machine failed, while the
   * request is not delivered. One sentence. A machine that is away is the
   * ordinary case, so the request waits and is never moved to the reader for it.
   */
  away?: string;
}

/**
 * `ask.relay` (#306): the daemon of a spawned thread puts its request in the
 * supervisor's thread on another machine of the fleet. It and `checkIn.relay`
 * are the two commands that put a turn in a thread of another machine. The receiving daemon writes the turn text
 * itself from these fields, so the sender cannot write words of its own into
 * a turn that covey marks as covey's.
 *  - `ask`: the request, as the first `covey ask:` turn.
 *  - `remind`: the one reminder. Refused with `busy` while the supervisor works.
 *  - `escalated`: the request now waits on the reader.
 */
export interface AskRelay {
  kind: "ask" | "remind" | "escalated";
  /** The supervisor, a thread on the receiving machine. */
  to: ThreadId;
  /** The thread that asked, on the sending machine. */
  from: { machineId: MachineId; machineName: string; threadId: ThreadId; title: string };
  item: ApprovalItem | QuestionItem;
  /** For `escalated`: why the reader holds it now. */
  reason?: string;
}

/** What the supervisor's daemon answers to `ask.relay`. */
export type AskRelayAnswer =
  | { delivered: true }
  | { busy: true }
  /** The supervisor is archived, moved or deleted. One sentence. */
  | { gone: string };

/** One question inside an `AskUserQuestion` call. */
export interface QuestionAsk {
  /**
   * The question text, verbatim. The CLI keys the answer by this exact string
   * and drops a question it finds no key for, so never reword it.
   */
  question: string;
  /** Short chip label the tool supplies, e.g. "Auth method". */
  header?: string;
  /** Null when the tool offered no choices, so the answer is free text. */
  options: { label: string; description?: string }[] | null;
}

/**
 * An `AskUserQuestion` call. The tool asks one to four questions at a time and
 * the CLI expects an answer for each one, so this holds a list even though one
 * question is the common case.
 */
export interface QuestionItem extends ItemBase {
  kind: "question";
  requestId: string;
  /** One to four questions, in the order the tool asked them. */
  questions: QuestionAsk[];
  /** One answer for each question, in the same order. Empty until answered. */
  answers: string[];
  status: "pending" | "answered" | "expired";
  /** Where the daemon sent this request first. Absent: it asks the reader. */
  route?: AskRoute;
}

/** The shape a daemon wrote before covey handled more than one question. */
interface LegacyQuestionItem {
  prompt?: string;
  options?: { label: string; description?: string }[] | null;
  answer?: string | null;
}

/**
 * The questions on an item. Items live in the database as JSON and replay
 * verbatim, so a transcript written before the list existed still reads.
 */
export function questionAsks(item: QuestionItem): QuestionAsk[] {
  if (Array.isArray(item.questions)) return item.questions;
  const old = item as LegacyQuestionItem;
  return [{ question: old.prompt ?? "", options: old.options ?? null }];
}

/** The answers on an item, from either shape. See `questionAsks`. */
export function questionAnswers(item: QuestionItem): string[] {
  if (Array.isArray(item.answers)) return item.answers;
  const old = item as LegacyQuestionItem;
  return old.answer ? [old.answer] : [];
}

export interface SystemNoteItem extends ItemBase {
  kind: "note";
  tone: "info" | "warning";
  text: string;
  /**
   * Files covey shows in the conversation (#160), already in the thread's file
   * store and served by that machine's `/file` route.
   *
   * This is how an agent shows its own work: `covey show shot.png` copies the
   * file into the store and writes one of these notes. The web client paints
   * an image as an image and a video as a player; the TUI names each file and
   * links it to the route, so a ctrl+click opens it in a browser.
   *
   * Optional, so a client older than the field paints the note's text and
   * nothing else, which is what it did before.
   */
  files?: Attachment[];
}

export interface ErrorItem extends ItemBase {
  kind: "error";
  text: string;
}

/**
 * A command the reader ran from the composer with `!`, in the thread's
 * directory, on the daemon's machine.
 *
 * The command runs in a pty, so `sudo`, a `[y/N]` prompt and a full-screen
 * program such as `claude` all work. The bytes stream to the client that ran
 * it over the `terminal` push, and this item is the record every client
 * paints. When the command ends, covey sends its output to the agent as a
 * turn, and this item stands in that turn's place in the transcript.
 *
 * Covey keeps what the program wrote to the screen, and never the keys as
 * such. What the reader typed is kept only where the terminal showed it: an
 * answer at a `[y/N]` prompt is on the screen, and a password is not,
 * because a password prompt switches echo off.
 */
export interface ShellRunItem extends ItemBase {
  kind: "shell";
  /** The line after the `!`. */
  command: string;
  /** The directory the command ran in. */
  cwd: string;
  /** `error` is a command that could not start; `text` says why. */
  status: "running" | "done" | "error";
  exitCode: number | null;
  /** The signal that ended the command, such as `SIGINT`. */
  signal: string | null;
  /** The stream to attach to while the command runs, and null after. */
  terminalId: TerminalId | null;
  /**
   * The command needs the whole panel: it draws a screen, it asks for a
   * password, or it waits at a prompt. A client shows the live terminal in
   * place of the transcript while this is true and the command runs.
   */
  panel: boolean;
  /**
   * The program drew its own screen: it used the alternate screen, or it put
   * the terminal in raw mode and read the keys itself. Such a program can
   * draw what the reader types, so covey keeps none of its output.
   */
  drew: boolean;
  /**
   * What the command wrote, as plain text, up to `SHELL_OUTPUT_CHARS`. The
   * tail while it runs, and the whole after. Null when `drew` is true.
   */
  output: string | null;
  /** Lines cut from the head of `output` to keep it under the cap. */
  cutLines?: number;
  /** Why the command could not start. */
  text?: string;
}

/** The most of a `!` command's output that covey keeps and sends to the agent. */
export const SHELL_OUTPUT_CHARS = 32 * 1024;

/** The longest command line a reader may run with `!`. */
export const MAX_SHELL_COMMAND = 8 * 1024;

export interface Attachment {
  /**
   * What the file is called. For a file inside a dropped directory this is the
   * path the file had inside it, such as `shots/before.png`, so the name alone
   * says where the file belongs.
   */
  name: string;
  /**
   * Absolute path. On the wire this is the path on the machine the file was
   * dropped on (the TUI's); the daemon rewrites it to its own local copy before
   * persisting, so a stored attachment always points at a file the daemon owns.
   */
  path: string;
  mimeType: string;
  /**
   * Base64 contents, carried inline so a file dropped on the TUI reaches a
   * daemon on another machine. Transport only — the daemon writes the bytes to
   * disk and strips this before the attachment is persisted on a timeline item,
   * so snapshots never replay megabytes of base64.
   *
   * Absent means the bytes are on the daemon already. For a file over
   * `MAX_ATTACHMENT_BYTES` that is because the client streamed it to
   * `POST /upload` first — the one route such a file takes — and `path` is the
   * copy that route made in the thread's own file store.
   */
  data?: string;
  /**
   * How `data` is packed. Absent means the bytes of the file as they are;
   * `gzip` means the client deflated them, because a log or a source tree goes
   * over the wire many times smaller that way. The daemon unpacks before it
   * writes, so nothing downstream of the store ever sees this.
   */
  packing?: "gzip";
  /**
   * The name of the directory this file was dropped inside, when a directory
   * was dropped rather than a file. Every file of one directory carries the
   * same `dir`, which makes them one chip in the composer and one folder in
   * the thread's file store.
   */
  dir?: string;
}

/**
 * What one drop may weigh, unpacked, across every file that travels *inline*.
 *
 * An inline drop rides as base64 in the `turn.send` command, so this bounds
 * the websocket frame as well: 32 MB of bytes is about 43 MB of base64, under
 * the 64 MB the daemon's socket accepts.
 *
 * It is also the line above which covey asks the reader. Below it a drop costs
 * nothing anybody would notice; above it the file goes over `POST /upload`
 * instead, which is minutes of a mobile link and megabytes in the worktree,
 * and that is a cost only the person paying it may agree to. Two caps bound
 * two different things and neither one bounds the other: this one is the frame,
 * `MAX_UPLOAD_BYTES` is the disk.
 */
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

/**
 * What one file may weigh and still reach a thread at all, once the reader has
 * said yes to it.
 *
 * These bytes never cross the socket. A file over `MAX_ATTACHMENT_BYTES` is
 * streamed to `POST /upload` on the daemon that holds the thread, which writes
 * it straight into that thread's file store, so neither end ever holds the
 * whole file in memory and the frame stays where it was. That is the whole
 * reason the ceiling can be this high: it bounds the disk in a worktree and
 * the reader's patience, and nothing else.
 *
 * A phone is why it exists (`mobile/`): a video is the one thing a reader
 * cannot shrink on the device, and `shrinkImage`'s answer — scale it down —
 * is no answer for a recording of a bug.
 */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

/**
 * What one image may weigh and still be shown to the model. The Anthropic API
 * refuses an image over 5 MB, so a bigger one is scaled down before it is sent
 * (`shrinkImage`) and anything left over the limit reaches the agent as a file
 * on disk instead of as an image block.
 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * The longest either edge of an image may be and still be shown to the model.
 *
 * This is the API's *other* image limit, and it is not a size in bytes: in a
 * request that carries many images, one whose width or height is over this is
 * refused outright — `At least one of the image dimensions exceed max allowed
 * size for many-image requests: 3000 pixels`. A conversation with a few dozen
 * pictures in it is such a request, and every turn of it resends them all.
 *
 * So the two limits catch different files and covey has to read both (#236).
 * A 4096x3072 photograph off a phone is about 1.5 MB — far under
 * `MAX_IMAGE_BYTES`, so weighing it finds nothing wrong — and it is over this
 * by a thousand pixels. It went in without complaint and then broke every
 * later turn of the thread it landed in, because the refusal arrives when the
 * *conversation* grows, not when the picture does.
 *
 * `SHRINK_LONG_EDGE` is comfortably under it, so an image covey scaled is an
 * image that passes.
 */
export const MAX_IMAGE_EDGE = 3000;

/**
 * The long edge covey shrinks an oversized image to.
 *
 * The model never sees more than this: the API scales an image past its
 * resolution tier down before it reads it — 2576 px on the current models,
 * 1568 px on the standard tier — so taking a 5120 px screenshot down to 2576 px
 * costs nothing the model would have read, and takes a 12 MB PNG under the cap.
 * Scaling comes first and quality second, because heavy JPEG compression is
 * what makes the text in a screenshot hard to read.
 *
 * Every client that shrinks reads it: the TUI shells out to `sips` or
 * `magick`, and the page draws the image on a canvas (#135).
 */
export const SHRINK_LONG_EDGE = 2576;

/**
 * Above this, the client tries `gzip` on a file before it sends it, and keeps
 * the result when it saved anything worth the unpacking. Below it the saving
 * is not worth a second copy of the bytes in memory.
 */
export const PACK_ATTACHMENT_BYTES = 1024 * 1024;

/**
 * How many files one dropped directory may carry. A drop is meant to be the
 * files a person means to talk about; a whole `node_modules` is not, and a
 * refusal that says the count is kinder than a minute of reading.
 */
export const MAX_DIRECTORY_FILES = 200;

/**
 * What one file shown in the conversation may weigh (#160).
 *
 * These bytes never cross the socket — the daemon copies the file on its own
 * disk and serves it over HTTP, a range at a time — so the cap is not the
 * frame size. It is there so a runaway agent cannot fill the worktree, and it
 * is large enough for a screen recording of a minute.
 */
export const MAX_SHOWN_BYTES = 128 * 1024 * 1024;

/** How many files one `covey show` may name. */
export const MAX_SHOWN_FILES = 20;

/**
 * What one file read out of a thread's working directory may weigh.
 *
 * `thread.readFile` carries the bytes inline, as base64 in one rpc answer, so
 * this bounds the frame: 8 MB of bytes is about 11 MB of base64, well under
 * the 64 MB the daemon's socket accepts. It is the cap a caller gets when it
 * names none; a caller that wants less says so with `maxBytes`.
 *
 * A file over the cap is not an error. The answer carries the first
 * `maxBytes` of it and says `truncated`, because the head of a log is worth
 * more to the reader than a refusal.
 */
export const MAX_THREAD_FILE_BYTES = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Shared folders
// ---------------------------------------------------------------------------

/** Who shares a folder: the threads of one project, of one fleet, or of all of covey. */
export type SharedScope = "project" | "fleet" | "covey";

/** One shared folder. `projectId` names the project for the scope `project`, on the machine that is asked. */
export interface SharedRef { scope: SharedScope; projectId?: ProjectId }

/** One shared folder of a machine, as `covey files` lists it. */
export interface SharedFolder extends SharedRef {
  /** The title of the project, or the name of the fleet. Empty for all of covey. */
  name: string;
  /** The absolute path of the folder on that machine. */
  path: string;
  /** How many files a sync can carry. */
  files: number;
}

/** One file of a shared folder. `path` is relative and has `/` between its parts on every platform. */
export interface SharedFile { path: string; hash: string; size: number }

export interface SharedManifest {
  files: SharedFile[];
  /** What a sync does not carry, and why. A directory stands for everything in it. */
  skipped: { path: string; why: string }[];
  /** The hash of each file that this machine and `peer` last held in common. */
  agreed: Record<string, string>;
  /** Names this folder and this record. `shared.agree` hands it back, and a daemon refuses one that is out of date. */
  state: string;
}

/** The largest file that a sync of a shared folder carries. It bounds the frame, as `MAX_THREAD_FILE_BYTES` does. */
export const MAX_SHARED_FILE_BYTES = MAX_THREAD_FILE_BYTES;
/** The most files that one shared folder may hold for a sync. */
export const MAX_SHARED_FILES = 5000;

/** Image media types the model accepts. */
export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;

export function isImageMime(m: string): boolean {
  return (IMAGE_MIME_TYPES as readonly string[]).includes(m);
}

// ---------------------------------------------------------------------------
// Commands typed in the composer (the `/` prefix)
// ---------------------------------------------------------------------------

/**
 * One entry of the `/` menu.
 *
 * The SDK owns most of the list: `Query.supportedCommands()` gives it at the
 * start of a session, and the SDK pushes a whole new list when it finds more
 * skills. `source` keeps a place beside that list for covey's own commands,
 * which the client answers itself instead of sending to the agent.
 */
export interface SlashCommandInfo {
  /** Command name, without the leading slash. */
  name: string;
  description: string;
  /** Hint for the arguments, e.g. `<file>`. Empty when the command takes none. */
  argumentHint: string;
  /** Other names for the same command, e.g. `cost` for `usage`. */
  aliases?: string[];
  /** `sdk` = send the line to the agent. `covey` = the client acts on it. */
  source: "sdk" | "covey";
}

/** One candidate for the `@` menu: a name in a directory under the thread. */
export interface PathEntry {
  name: string;
  isDir: boolean;
}

/**
 * The commands a thread knows about. A thread that has never had a session
 * carries the newest list a sibling thread's session reported, so the menu
 * is there for the first message. `null` is "not known yet" — no session on
 * the machine has reported a list. An empty array is "the session answered,
 * and it has no commands".
 */
export type ThreadCommands = SlashCommandInfo[] | null;

// ---------------------------------------------------------------------------
// Runs: one request from the operator, many threads, one goal
// ---------------------------------------------------------------------------

/**
 * A **run** is a named group of threads with one goal — one task each, across
 * as many machines as the operator lets it use. Call it a run: it has a
 * beginning, an end and a result.
 *
 * Where it lives: the run record belongs to the daemon the operator started it
 * from, because a run outlives a client restart. The members' threads belong to
 * whichever daemon runs them. Only a client holds connections to every machine,
 * so the client is the party that dispatches and that keeps the record honest;
 * the daemon is the durable store and the fan-out point for the sidebar.
 */
export interface Run {
  id: string;
  /** The machine whose daemon stores this run. */
  machineId: MachineId;
  /** What the operator called it, e.g. "covey issues". */
  name: string;
  /**
   * The thread that asked for this run, on this machine. A run an agent
   * started sits under that thread in the sidebar, the same place a thread it
   * started sits. Absent on a run the operator made in the TUI, and on every
   * run created before this field existed: such a run sits under the project
   * its members work in.
   *
   * The caller sets it, exactly as `ThreadOrigin.parentThreadId` is set, and
   * the daemon drops an id that names no thread of its own.
   */
  parentThreadId?: ThreadId;
  /** The one goal, in the operator's words. */
  goal: string;
  /**
   * The brief every member gets, before substitution. See `BRIEF_TOKENS`: a
   * member's own task, branch, port and directories are written into it, which
   * is the whole reason a run exists rather than a loop over `turn.send`.
   */
  briefTemplate: string;
  members: RunMember[];
  /** Set when the operator closes the run; the record stays. */
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One task, one thread, one machine. */
export interface RunMember {
  /** Stable for the life of the run. */
  id: string;
  task: RunTask;
  /** Where the work goes. The operator may change it until dispatch. */
  machineId: MachineId;
  /** The project on that machine the thread is made in. */
  projectId: ProjectId | null;
  /** The thread doing the work, once dispatch made one. */
  threadId: ThreadId | null;
  branch: string | null;
  worktreePath: string | null;
  pullRequest: RunPullRequest | null;
  state: RunMemberState;
  /** Why it is blocked, or what it is waiting for. Free text, operator's words. */
  note: string | null;
  /** This member's own port and directories. Nobody else in the run gets them. */
  resources: MemberResources;
  /** The brief as it was sent, after substitution. Null until dispatch. */
  brief: string | null;
  dispatchedAt: string | null;
  updatedAt: string;
  /**
   * Gates, the conflict queue and the merge order — issue #45. This is the
   * named place that half attaches to. Dispatch and tracking carry it and
   * never read it, so the two halves land separately.
   */
  review?: RunMemberReview | null;
}

/**
 * Per-member review state: what the gate decided, the evidence the member
 * recorded, where it sits in the merge queue, and what the audit found on its
 * branch after a merge. #44 carries this through the store and the wire and
 * never reads it. See "Integration of a run" at the end of this file.
 */
export interface RunMemberReview {
  /** The gate, as it was last read. It goes stale when the base head moves. */
  gate: GateVerdict | null;
  /** The record that the member's test fails without its fix. */
  evidence: RegressionEvidence | null;
  /** This member's place in the merge queue, and the brief it was sent. */
  queue: QueuePosition | null;
  /** Set when the audit finds commits on a merged branch that the base lacks. */
  audit: AuditFinding | null;
  /** When the run last read the gate, ISO 8601. */
  checkedAt: string | null;
}

/**
 * `dispatched → working → review → merged`, plus `blocked` and `withdrawn`.
 *
 * `blocked` is not an error. Three members of the run of 2026-09-16 were
 * legitimately blocked on another member's work.
 *
 * `withdrawn` is an ordinary outcome beside `merged`: a task cancelled after
 * the agent built it still produced the reasoning that the replacement issue
 * was written from.
 */
export type RunMemberState =
  | "planned"
  | "dispatched"
  | "working"
  | "review"
  | "merged"
  | "blocked"
  | "withdrawn";

/** A member's state in the operator's words. */
export function runMemberStateLabel(s: RunMemberState): string {
  return s === "review" ? "in review" : s;
}

/** A member nobody is waiting on any more. */
export function isFinalMemberState(s: RunMemberState): boolean {
  return s === "merged" || s === "withdrawn";
}

/**
 * One task in a run.
 *
 * A GitHub issue is the source worth building for: the issue is a durable place
 * for the agent to report, and `Closes #N` closes the loop when the change
 * lands. A plain line of text works too, and is worth less.
 */
export interface RunTask {
  /** Stable key inside the run: `#44`, or `t3` for a plain line. */
  key: string;
  title: string;
  /** The issue number, when the task came from GitHub. */
  issue: number | null;
  url: string | null;
  /** What a machine must have for this task. Placement obeys every one. */
  requires: TaskRequirement[];
}

/**
 * A requirement a machine has to meet: `os=darwin`, `arch=arm64`,
 * `needs=tmux`, `machine=pi`. Two tasks of the run of 2026-09-16 could only be
 * done on macOS and one only on the Pi, so this is not decoration.
 */
export interface TaskRequirement {
  kind: "os" | "arch" | "tool" | "machine";
  value: string;
}

/**
 * The port and directories one member owns, and nobody else in the run does.
 *
 * This is the defect that made issue #44 necessary. The brief of
 * 2026-09-16 gave all fifteen agents the same throwaway port; one of them ran
 * `covey stop --port 3799` and stopped a daemon another agent had started.
 * Bookkeeping is what a program is for.
 */
export interface MemberResources {
  /** A port for a throwaway daemon. Never the machine's real one. */
  port: number;
  coveyHome: string;
  coveyConfig: string;
}

/**
 * The pull request a member's branch has, if any. Identity and state only:
 * whether it *may merge*, and in what order, is issue #45.
 */
export interface RunPullRequest {
  number: number;
  title: string;
  url: string;
  /** `OPEN`, `MERGED` or `CLOSED`, as `gh` reports it. */
  state: string;
  isDraft: boolean;
  headRefName: string;
  /** When the daemon read it. */
  readAt: string;
}

// ---------------------------------------------------------------------------
// An issue or a pull request, as the client shows it (#108)
// ---------------------------------------------------------------------------

/** One review on a pull request. */
export interface GitHubReview {
  author: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED` or `PENDING`. */
  state: string;
  body: string;
  submittedAt: string | null;
  url: string | null;
}

/** One comment on an issue or a pull request, in the conversation. */
export interface GitHubComment {
  author: string;
  body: string;
  createdAt: string | null;
  url: string | null;
}

/** What an issue and a pull request share. */
export interface GitHubItemBase {
  number: number;
  title: string;
  url: string;
  /** The login that opened it, or null when `gh` did not say. */
  author: string | null;
  body: string;
  createdAt: string | null;
  closedAt: string | null;
  labels: string[];
  comments: GitHubComment[];
  /** The login `gh` acts as on that machine, or null when it cannot say. */
  viewer: string | null;
  /** When the daemon read it. */
  readAt: string;
}

export interface GitHubIssue extends GitHubItemBase {
  kind: "issue";
  state: "OPEN" | "CLOSED";
}

export interface GitHubPullRequest extends GitHubItemBase {
  kind: "pull";
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN`, as `gh` reports it. */
  mergeable: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty when no rule asks for a review. */
  reviewDecision: string;
  additions: number;
  deletions: number;
  files: string[];
  /** The check runs, one `CheckSummary` each, the same read the gate makes. Never `mergeStateStatus`. */
  checks: CheckSummary[];
  reviews: GitHubReview[];
  mergedAt: string | null;
}

/** GitHub numbers issues and pull requests in one space, so one number is one of the two. */
export type GitHubItem = GitHubIssue | GitHubPullRequest;

/** What a person may do to an item from the client. Each one is a `gh` write. */
export type GitHubAction =
  /** A review on a pull request. `body` is the review text; `request_changes` needs one. */
  | { kind: "review"; event: "approve" | "request_changes" | "comment"; body?: string }
  /** A comment on an issue or a pull request. */
  | { kind: "comment"; body: string }
  /** Merge a pull request. Omitted, the method is `merge`. */
  | { kind: "merge"; method?: MergeMethod }
  /** Close or reopen an issue or a pull request. */
  | { kind: "close" }
  | { kind: "reopen" };

/**
 * What a brief template may say. Every token is replaced per member, so the
 * brief an agent reads names its own port, its own directories and its own
 * branch — and no other member's.
 *
 * A template may also carry `{{#issue}}…{{/issue}}` and `{{^issue}}…{{/issue}}`
 * around a block that belongs only to a task with an issue number, or only to
 * one without. A task typed as a line of text has no issue, and a brief that
 * tells the agent to write `Closes ` is worse than one that says nothing.
 */
export const BRIEF_TOKENS: { token: string; means: string }[] = [
  { token: "{{run}}", means: "the run's name" },
  { token: "{{goal}}", means: "the run's goal" },
  { token: "{{task}}", means: "this member's task title" },
  { token: "{{issue}}", means: "`#44`, or empty for a plain task" },
  { token: "{{url}}", means: "the issue's URL, or empty" },
  { token: "{{machine}}", means: "the machine this member runs on" },
  { token: "{{branch}}", means: "the branch the worktree was made on" },
  { token: "{{port}}", means: "this member's own port" },
  { token: "{{home}}", means: "this member's own COVEY_HOME" },
  { token: "{{config}}", means: "this member's own COVEY_CONFIG" },
  { token: "{{member}}", means: "`3 of 15`" },
];

/** What a run adds up to, for the sidebar row and the run panel header. */
export interface RunTally {
  total: number;
  planned: number;
  dispatched: number;
  working: number;
  review: number;
  merged: number;
  blocked: number;
  withdrawn: number;
  /** Machines the members are spread over. */
  machines: number;
}

export function tallyRun(run: Run): RunTally {
  const t: RunTally = { total: 0, planned: 0, dispatched: 0, working: 0, review: 0, merged: 0, blocked: 0, withdrawn: 0, machines: 0 };
  const machines = new Set<string>();
  for (const m of run.members) {
    t.total++;
    t[m.state]++;
    machines.add(m.machineId);
  }
  t.machines = machines.size;
  return t;
}

/**
 * Where the run is as a whole. Derived, never stored: a stored copy would go
 * out of step with the members it describes, and the members are the truth.
 */
export function runState(run: Run): "planning" | "running" | "finished" | "closed" {
  if (run.closedAt) return "closed";
  if (run.members.every((m) => m.state === "planned")) return "planning";
  return run.members.every((m) => isFinalMemberState(m.state)) ? "finished" : "running";
}

/** What `run.create` carries. The daemon adds the timestamps and nothing else. */
export interface RunInit {
  runId: string;
  name: string;
  goal: string;
  briefTemplate: string;
  members: RunMemberInit[];
  /** The thread that asked for the run. Omitted = the daemon reads the thread
   *  the connection named at `hello`, and otherwise the run has no parent. */
  parentThreadId?: ThreadId;
}

/** A member as the client places it, before any thread exists. */
export interface RunMemberInit {
  id: string;
  task: RunTask;
  machineId: MachineId;
  projectId: ProjectId | null;
  resources: MemberResources;
  /**
   * Set when placement could not meet the task's requirements and put the
   * member somewhere anyway. The operator has to see that before dispatch,
   * because the machine cannot do the work.
   */
  note?: string | null;
}

/**
 * What one member's row may be changed to. The client owns dispatch and
 * tracking and patches the first group; issue #45 owns `review`.
 */
export type RunMemberPatch = Partial<
  Pick<
    RunMember,
    | "machineId" | "projectId" | "threadId" | "branch" | "worktreePath"
    | "pullRequest" | "state" | "note" | "resources" | "brief" | "dispatchedAt"
    | "review"
  >
>;

/** One repository the user can reach, as `gh repo list` reports it. */
export interface RepoInfo {
  /** `owner/name`. */
  nameWithOwner: string;
  isPrivate: boolean;
  /** ISO 8601, or null when the repository has no push yet. */
  pushedAt: string | null;
  /** The clone URL in the protocol `gh` is set to use, ssh or https. */
  cloneUrl: string;
  description: string;
}

/** The branches a remote has, for the base-branch pick of a new project. */
export interface RemoteBranches {
  /** Every branch on the remote, sorted; the default branch first. */
  branches: string[];
  /** The branch the remote's `HEAD` names, when it names one. */
  defaultBranch: string | null;
  /** Why the remote could not be read; null when it was. */
  error: string | null;
}

/** One GitHub issue, as `gh` reports it for a run's task list. */
export interface RunIssue {
  number: number;
  title: string;
  url: string;
  state: string;
  labels: string[];
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export interface ShellSnapshot {
  seq: number;
  machine: MachineInfo;
  projects: Project[];
  threads: Thread[];
  /**
   * The runs this daemon stores. A run's members may live on other machines;
   * this machine is only where the record is kept. Absent from a daemon built
   * before runs existed, so read it as an empty list.
   */
  runs?: Run[];
}

export interface ThreadSnapshot {
  seq: number;
  thread: Thread;
  items: TimelineItem[];
  /** True when older items exist beyond `items[0]`. */
  hasMore: boolean;
  /**
   * The `/` menu for this thread, or `null` while it is not known yet. It
   * rides the thread subscription rather than the `Thread` record, because the
   * shell snapshot carries every thread on the machine and the sidebar must
   * not pay for a command list per thread.
   */
  commands: ThreadCommands;
}

// ---------------------------------------------------------------------------
// Commands (client → daemon). Every command has a `commandId`.
// ---------------------------------------------------------------------------

export type Command =
  /**
   * Clone `url` into this machine's projects directory and record the project.
   * Refused, with code `exists`, when this machine already has a project for
   * the same repository. The clone can take minutes on a large repository;
   * the command answers when it is done, so the caller must wait as long as
   * the daemon does (ten minutes). `baseBranch` names the branch the threads
   * work from; refused, with code `no_branch`, when the remote has no such
   * branch. Without it the remote's default branch is the base.
   */
  | { type: "project.create"; url: string; title?: string; baseBranch?: string }
  /**
   * Make a project with no repository: one directory under this machine's
   * projects directory, where every thread of the project works. `local` is
   * the name the reader gave it, which the daemon slugs into `Project.localId`
   * — the same name on two machines is one project in the sidebar. `title` is
   * what the reader sees, and defaults to the name.
   *
   * Refused with code `exists` when this machine already has that local
   * project, and with code `bad_name` on a name `localProjectError` rejects.
   */
  | { type: "project.create"; local: string; title?: string }
  /** `baseBranch: null` returns the project to the remote's default branch.
   *  A thread that exists keeps its worktree; the next thread starts from the
   *  new base, and the next pull request targets it. */
  | {
      type: "project.update";
      projectId: ProjectId;
      title?: string;
      defaultModel?: string | null;
      baseBranch?: string | null;
      /** `false` returns the project to the default, which is off. */
      noChecksReady?: boolean;
    }
  /**
   * Turn a local project into a repository project, so the loop applies to it:
   * a worktree and a branch per thread, a pull request, the watch and the
   * automated review.
   *
   * `push` (the default) is for the machine whose directory becomes the
   * repository: the daemon commits what is in the project's directory, pushes
   * it to `url` as the first commit, clones it the way `project.create`
   * does, and moves every thread of the project into a worktree of its own.
   * The repository has to be **empty**; a remote that already has a branch is
   * refused with code `exists`, because reconciling two histories is not a
   * thing covey may decide for the reader.
   *
   * `push: false` is for every other machine of the pool, once one of them
   * has pushed: covey clones and moves the threads, and that machine's own
   * directory stays where it is, untouched and named in each thread's note.
   *
   * A thread that is busy keeps the directory it is working in — a running
   * turn must not have its files moved under it — and is told so. The old
   * directory is never deleted, exactly as `project.delete` never deletes a
   * clone.
   *
   * Refused with code `unsupported` on a project that is not local.
   */
  | { type: "project.makeGit"; projectId: ProjectId; url: string; push?: boolean }
  /**
   * Put a project away, or bring it back. Nothing but `Project.archivedAt`
   * moves: no thread is archived, no session is dropped and no watch ends.
   * It is how a reader with forty projects reads a sidebar again, and it is
   * the act `project.delete` is not — everything is still there afterwards.
   */
  | { type: "project.archive"; projectId: ProjectId; archived: boolean }
  | { type: "project.delete"; projectId: ProjectId }
  /**
   * Set or remove secrets of a project (#126). Every write is applied; a
   * `value` of `null` takes the name away. Refused, with code `bad_key`, on a
   * name `secretKeyError` rejects.
   *
   * The values go into this command and no further: the daemon stores them and
   * emits `project.upserted` carrying `secretKeys` alone.
   */
  | { type: "project.setSecrets"; projectId: ProjectId; secrets: SecretWrite[] }
  /**
   * Set or remove the machine secrets of this machine (#248, step 1b). They
   * belong to extensions: a command gets one only when its manifest names it,
   * and no session's environment ever holds one. Each machine holds its own
   * value, and a value never crosses to another machine.
   */
  | { type: "machine.setSecrets"; secrets: SecretWrite[] }
  /** Machine-wide defaults. Omitted fields are left alone; `null` clears one. */
  | {
      type: "machine.settings";
      defaultModel?: string | null;
      defaultPermissionMode?: PermissionMode | null;
      defaultStreaming?: boolean | null;
      /** Minutes a thread may sit idle before its session is released; `0` = never. */
      sessionIdleMinutes?: number | null;
      /** How many sessions stay live at one time on this machine. */
      maxLiveSessions?: number | null;
      /** Serve the web client from this machine, or stop. */
      webEnabled?: boolean | null;
      /** Archive a thread when its pull request merges; `false` turns it off. */
      archiveOnMerge?: boolean | null;
      /** Keep a copy of the conversations of the other machines of the fleet; `false` turns it off. */
      keepCopies?: boolean | null;
      /** The decision model (#206). The fields given are changed, the others stay; `null` clears all. */
      decisions?: DecisionPatch | null;
      /** Which fleet this machine belongs to; `null` or the default name puts it back in the default fleet. */
      fleet?: string | null;
      /** Listen on these addresses from now on: `loopback`, `tailnet`, `all`, or one address. */
      bind?: string;
    }
  /**
   * The other machines the web client this daemon serves should dial. The
   * whole list, every time; the daemon keeps it and hands it to the page in
   * `machine.access`. Only the TUI knows every machine, so only the TUI sends
   * this.
   */
  | { type: "machine.peers"; machines: PeerMachine[] }
  /**
   * What `machine.peers` was called before fleets took the word. A covey
   * older than fleets sends this name; the daemon reads it the same way. Do
   * not send it from new code.
   */
  | { type: "machine.fleet"; machines: PeerMachine[] }
  | {
      type: "thread.create";
      projectId: ProjectId;
      threadId: ThreadId;
      sessionId: string;
      title?: string;
      model?: string | null;
      permissionMode?: PermissionMode;
      /** Omitted = the machine's `defaultStreaming`, else off. */
      streaming?: boolean;
      /**
       * Who to record as the creator. A caller that knows better than its own
       * client name says so here — the TUI dispatches a run member, and that
       * thread is machinery even though a person's client asked for it.
       * Omitted = the daemon reads the name the connection gave at `hello`.
       */
      origin?: ThreadOrigin;
      /** The issue this thread takes, recorded as `thread.takeIssue` would. */
      issue?: number;
      /**
       * Run this thread on an ACP agent (#250), by `AcpAgentInfo.id`, rather
       * than on Claude Code. Refused, with code `unsupported`, when this
       * machine does not know the agent.
       */
      agent?: string;
      /**
       * How often the supervisor hears of this thread. Omitted = every
       * `CHECK_IN_DEFAULT_MS`. It says nothing on a thread with no supervisor.
       */
      checkIn?: CheckInEvery;
    }
  | { type: "thread.rename"; threadId: ThreadId; title: string }
  /**
   * Record the issue this thread owns, or clear it with `null`. Refused, with
   * code `taken`, when another live thread of the same project on this
   * machine holds the number: two agents must not take one issue.
   */
  | { type: "thread.takeIssue"; threadId: ThreadId; issue: number | null }
  /**
   * Watch a pull request the thread did not open through covey, by number, or
   * stop the watch with `null`. `thread.openPullRequest` starts a watch on its
   * own; this is for a pull request opened by hand.
   */
  | { type: "thread.watch"; threadId: ThreadId; number: number | null; maxRounds?: number; merge?: MergePolicy; mergeMethod?: MergeMethod }
  /**
   * Set the timer that wakes this thread, or clear it with `null`.
   *
   * `ms` is between `TIMER_MIN_MS` and `TIMER_MAX_MS`; the daemon refuses
   * anything else by name rather than clamping it, because a timer silently
   * moved is a timer the agent will wait the wrong length for. A second set
   * replaces the first. `note` is one line for the reader saying what the
   * thread waits for.
   */
  | { type: "thread.timer"; threadId: ThreadId; ms: number | null; note?: string | null }
  /**
   * Set how often the supervisor of this thread hears of it while it works, or
   * turn its check-ins off with `null` (`CheckInEvery`). A
   * connection that names a thread must be the supervisor.
   */
  | { type: "thread.checkIn"; threadId: ThreadId; every: CheckInEvery }
  /**
   * Change who merges, on a thread whose watch runs. A person who has looked
   * at the change and wants it landed switches the thread to `auto`; the
   * daemon merges on the next poll that finds it ready.
   */
  | { type: "thread.setMerge"; threadId: ThreadId; merge: MergePolicy; mergeMethod?: MergeMethod }
  /**
   * Empty the conversation and keep the thread (#16).
   *
   * Every item goes, the SDK session is dropped and its transcript deleted, so
   * the next turn starts a process with no memory of what came before. The
   * thread keeps its id, its project, its worktree, its secrets and its pull
   * request: this clears the conversation and nothing else. The title goes
   * back to the automatic state, so the next message names the thread again.
   *
   * The turn checkpoints stay. They describe real commits in the working tree,
   * which the clear does not touch.
   *
   * Refused, with code `busy`, while a turn runs or a message is queued.
   */
  | { type: "thread.clear"; threadId: ThreadId }
  | { type: "thread.archive"; threadId: ThreadId; archived: boolean }
  | { type: "thread.pin"; threadId: ThreadId; pinned: boolean }
  | { type: "thread.delete"; threadId: ThreadId }
  | { type: "thread.setPermissionMode"; threadId: ThreadId; mode: PermissionMode }
  | { type: "thread.setModel"; threadId: ThreadId; model: string | null }
  /**
   * Put one model on everything under a scope of this machine, and take back
   * every narrower choice inside it, so the newest choice is the one in force.
   * `project` sets that project's default and clears the model of each of its
   * threads. `machine` sets the machine's default and clears every project
   * default and every thread model on it. A fleet and the whole of covey are
   * this command sent to each of their machines; the client draws that line.
   * `null` makes no choice at that scope, so the next wider one decides.
   */
  | { type: "model.apply"; scope: "project"; projectId: ProjectId; model: string | null }
  | { type: "model.apply"; scope: "machine"; model: string | null }
  /**
   * Turn incremental text on or off for one thread. It applies to the live
   * session at once, mid-turn included, because the daemon always asks the SDK
   * for partial messages and decides here whether to forward them.
   */
  | { type: "thread.setStreaming"; threadId: ThreadId; streaming: boolean }
  /**
   * Set or remove secrets of one thread (#126), by the rules of
   * `project.setSecrets`. A name here hides the project's name of the same
   * spelling for this thread alone.
   *
   * The new environment reaches the thread's next session. A session that is
   * idle is released here so the next turn starts with it; a session in the
   * middle of a turn keeps the environment it started with, and the thread
   * gets a note saying so.
   */
  | { type: "thread.setSecrets"; threadId: ThreadId; secrets: SecretWrite[] }
  | {
      type: "turn.send";
      threadId: ThreadId;
      turnId: TurnId;
      text: string;
      attachments?: Attachment[];
      /**
       * The daemon sent this turn itself, so the item it writes is marked
       * (`UserMessageItem.system`). Only the daemon sets it: a client that
       * asked for it would be claiming a message it typed was covey's.
       */
      system?: boolean;
    }
  | { type: "turn.interrupt"; threadId: ThreadId }
  /**
   * Move in-flight tool calls off the critical path — ctrl+b. With `toolUseId`
   * only that call moves; without it every foreground call does, which is what
   * ctrl+b does in the Claude Code CLI. The turn continues either way.
   */
  | { type: "turn.background"; threadId: ThreadId; toolUseId?: string }
  | { type: "turn.cancelQueued"; threadId: ThreadId; turnId: TurnId }
  /** Restore the working tree to its state before `turnId` and drop that turn
   *  and everything after it from the conversation. */
  | { type: "turn.revert"; threadId: ThreadId; turnId: TurnId }
  | {
      type: "approval.respond";
      threadId: ThreadId;
      requestId: string;
      behavior: "allow" | "deny";
      /** Pass the SDK suggestions back to persist an "always allow" rule. */
      updatedPermissions?: unknown[];
      message?: string;
    }
  | {
      type: "question.respond";
      threadId: ThreadId;
      requestId: string;
      /** The first answer. A daemon that predates `answers` reads only this. */
      answer: string;
      /** One answer for each question on the item, in order. */
      answers?: string[];
    }
  | { type: "session.stop"; threadId: ThreadId }
  /**
   * Start a run. The client has already placed the members and allocated their
   * resources; this writes the record, which is what makes the run survive the
   * client. Creating a run that is already here is a no-op, so a retry is safe.
   */
  | { type: "run.create"; run: RunInit }
  /** Omitted fields are left alone. `closedAt: null` reopens a closed run. */
  | {
      type: "run.update";
      runId: string;
      name?: string;
      goal?: string;
      briefTemplate?: string;
      closedAt?: string | null;
    }
  /** Add a task to a run in flight, without tearing the run down. */
  | { type: "run.member.add"; runId: string; member: RunMemberInit }
  | { type: "run.member.patch"; runId: string; memberId: string; patch: RunMemberPatch }
  /** Drop a member that was never dispatched. A dispatched one is `withdrawn`. */
  | { type: "run.member.remove"; runId: string; memberId: string }
  | { type: "run.delete"; runId: string };

export type CommandEnvelope = Command & { commandId: string };

export interface CommandAck {
  commandId: string;
  ok: true;
  /** Seq of the last event this command produced, for read-your-writes. */
  seq: number;
}

export interface CommandError {
  commandId: string;
  ok: false;
  code: string;
  message: string;
}

// ---------------------------------------------------------------------------
// Events (daemon → client)
// ---------------------------------------------------------------------------

export type ShellEvent =
  | { seq: number; kind: "machine.updated"; machine: MachineInfo }
  | { seq: number; kind: "project.upserted"; project: Project }
  | { seq: number; kind: "project.removed"; projectId: ProjectId }
  | { seq: number; kind: "thread.upserted"; thread: Thread }
  | { seq: number; kind: "thread.removed"; threadId: ThreadId }
  /** The whole run, every time — the same rule timeline items follow, so a
   *  client that reconnects mid-run sees what one that watched throughout does. */
  | { seq: number; kind: "run.upserted"; run: Run }
  | { seq: number; kind: "run.removed"; runId: string };

export type ThreadEvent =
  | { seq: number; kind: "item.upserted"; item: TimelineItem }
  | { seq: number; kind: "item.removed"; itemId: ItemId }
  | { seq: number; kind: "thread.updated"; thread: Thread }
  /**
   * Every item of the thread has gone (`thread.clear`, #16). One event rather
   * than an `item.removed` for each, because a long transcript would be a
   * thousand of them, and a client that reconnects reads this after the
   * upserts it replays — so the empty map is what it ends with either way.
   */
  | { seq: number; kind: "thread.cleared" }
  /** The whole `/` menu, every time. The SDK replaces its list rather than
   *  patching it, so this event replaces the client's copy too. */
  | { seq: number; kind: "commands.updated"; commands: SlashCommandInfo[] };

/** Distributive Omit that preserves discriminated unions. */
export type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never;
export type ShellEventBody = DistributiveOmit<ShellEvent, "seq">;
export type ThreadEventBody = DistributiveOmit<ThreadEvent, "seq">;

// ---------------------------------------------------------------------------
// The thread's own shell (#10)
// ---------------------------------------------------------------------------

/**
 * One shell a reader opened on a thread.
 *
 * The shell runs on the *daemon's* machine, because that is where the thread's
 * working directory is: in the normal setup the client is a laptop and the
 * worktree is a path on another host, so a shell spawned by the client would
 * open in the wrong place. The bytes cross the same socket everything else
 * does.
 *
 * There is no pty. `node-pty` is native and this repository blocks install
 * scripts, and node has no pty of its own, so the shell is driven through
 * pipes — enough for `git status`, `ls` and `pnpm test`, and not enough for a
 * full-screen program. `terminal.ts` in the daemon says what that costs and
 * what it buys.
 */
export interface TerminalInfo {
  terminalId: TerminalId;
  threadId: ThreadId;
  /** Where the shell stands now, which a `cd` moves. */
  cwd: string;
  /** The shell covey started, as a path. */
  shell: string;
  /** A command is running, so the next thing typed goes to its stdin. */
  busy: boolean;
  /** What the last command exited with, or null before the first one. */
  exitCode: number | null;
  /**
   * Everything the shell has written, up to `TERMINAL_SCROLLBACK_BYTES`.
   *
   * Handed back on every open, so a reader who shut the panel and opened it
   * again — or whose client reconnected — reads what they were looking at.
   * The same rule a thread snapshot follows, for the same reason.
   */
  scrollback: string;
}

export type TerminalId = string;

export type TerminalEvent =
  /**
   * Bytes the shell wrote. stdout and stderr arrive as one stream, in the
   * order the pipes delivered them, because that is the order a terminal
   * would have shown them in.
   */
  | { kind: "output"; data: string }
  /** A command ended. `cwd` is where the shell stands after it, so a `cd` shows. */
  | { kind: "ran"; exitCode: number; cwd: string }
  /** The shell itself ended, by `terminal.close`, by `exit`, or by dying. */
  | { kind: "exit"; code: number | null; signal: string | null }
  /**
   * The pty of a `!` command changed size (#253). A command has one pty and
   * any number of clients, so a client paints at the size the pty has, which
   * this event says, and not at a size of its own. Only a `!` command sends
   * it; the thread's shell has no pty.
   */
  | { kind: "resize"; cols: number; rows: number };

/**
 * How much of a shell's output the daemon keeps for a reader who comes back.
 *
 * A quarter of a megabyte is a few thousand lines of build output: enough that
 * closing the panel to read the transcript and opening it again does not lose
 * the failure the reader was looking at, and small enough that eight idle
 * shells cost less than one Claude session.
 */
export const TERMINAL_SCROLLBACK_BYTES = 256 * 1024;

/**
 * The most shells one daemon keeps at once.
 *
 * A shell costs a few megabytes, so this is not a memory bound; it is a bound
 * on how many forgotten shells a long-lived daemon accumulates. Past it the
 * daemon closes the one idle longest, never one that is running something.
 */
export const MAX_TERMINALS = 8;

/** The longest thing a client may send to a shell at once. */
export const MAX_TERMINAL_INPUT = 64 * 1024;

/** What a client may send to a shell's process group. Nothing else is allowed. */
export type TerminalSignal = "int" | "quit" | "term";

// ---------------------------------------------------------------------------
// Thread transfer (move between machines)
// ---------------------------------------------------------------------------

/**
 * Self-contained export of a thread. Produced by the source daemon, handed
 * by the client to the destination daemon. Contains everything needed to
 * `resume` the SDK session on another machine: our own timeline plus the
 * raw SDK transcript entries captured through the SessionStore mirror.
 */
export interface ThreadExport {
  version: 1;
  exportedAt: string;
  sourceMachineId: MachineId;
  sourceMachineName: string;
  project: Pick<Project, "title" | "workspaceRoot" | "repositoryIdentity" | "baseBranch" | "kind" | "localId" | "chatOf"> & {
    /** The `origin` URL of the source project, so the destination can clone it. */
    remoteUrl?: string | null;
  };
  thread: Thread;
  items: TimelineItem[];
  /** Set when the export is a machine's copy of a conversation whose own machine is away. */
  fromCopy?: true;
  /** SDK transcript, keyed by subpath ("" = main, else subagent id). */
  transcripts: { subpath: string; entries: Record<string, unknown>[] }[];
}

// ---------------------------------------------------------------------------
// Copies of the conversations of other machines
// ---------------------------------------------------------------------------

/** What changed on a machine since a revision, for a machine that keeps a copy. */
export interface SyncChanges {
  /** Names the database. Another value means every revision before it says nothing. */
  store: string;
  /** The fleet that machine is in now. A machine of another fleet keeps no copy. */
  fleet: string | null;
  /** Ask with this value the next time. */
  rev: number;
  /** `thread` is null when the thread was deleted. */
  threads: { id: ThreadId; rev: number; thread: Thread | null }[];
  projects: { id: ProjectId; project: Project | null }[];
}

/**
 * One part of a conversation: its items, or the lines of its transcript.
 * `epoch` moves whenever a row is taken away (a revert, a `/clear`). When it is
 * not the one the caller holds, the answer starts from the first row and the
 * caller must drop what it has.
 */
export interface SyncPart {
  epoch: string;
  /** The part starts at the first row, so it replaces what the caller has. */
  fromStart: boolean;
  /** Ask with this cursor for the next part. */
  cursor: number;
  more: boolean;
  count: number;
  /** A gzipped JSON array of the rows, as base64. Empty when `count` is 0. */
  data: string;
}

/** One machine whose conversations this machine keeps a copy of. */
export interface CopySource {
  machineId: MachineId;
  name: string;
  /** When this machine last read everything that was new, or null before the first time. */
  syncedAt: string | null;
  /** The conversations in the copy. */
  threads: number;
  /** The conversations with something still to read. */
  behind: number;
  /** Why the last try failed, or null when it worked. */
  error: string | null;
}

/** The projects and threads of a machine that is away, from a copy. */
export interface CopyShell {
  source: CopySource;
  projects: Project[];
  threads: Thread[];
}

/** What became of the first copy of a conversation that another machine continued. */
export type CopySettled = "moved" | "diverged" | "busy" | "gone";

/** The answer to `copy.settle`. For `gone`, `movedTo` names the thread that has the conversation, when there is one. */
export interface CopySettleAnswer {
  state: CopySettled;
  movedTo?: { machineId: MachineId; machineName: string; threadId: ThreadId };
}

// ---------------------------------------------------------------------------
// RPC framing
// ---------------------------------------------------------------------------

export interface RpcMethods {
  /**
   * `threadId` is the thread this connection speaks *for*: an agent running
   * inside a covey thread reads `COVEY_THREAD_ID` from its environment and
   * gives it here, so every thread and every run it creates is recorded as a
   * child of that thread. Self-declared, like `client`, and a hint for a
   * reader rather than a permission. The daemon ignores an id it does not know.
   */
  /**
   * `adminKey` claims the admin tier for this connection (#247). The daemon
   * gives the key to the session of the covey chat and to no other session,
   * and it accepts the claim over loopback alone. A connection that makes no
   * claim, or a wrong one, is an ordinary connection: nothing tells it apart
   * until it asks for `admin.command`, which it is then refused by name.
   */
  "hello": { params: { protocolVersion: number; client: string; threadId?: ThreadId; adminKey?: string }; result: MachineInfo };
  /**
   * Does this socket still carry bytes? (#217)
   *
   * A computer that goes to sleep leaves its socket half open: the daemon
   * receives no FIN, both kernels keep the connection in `ESTABLISHED`, and a
   * client reads its own `readyState` as `OPEN` for as long as it cares to
   * look. So a client asks, and the answer is the whole of the result — there
   * is nothing to report and nothing to carry back.
   *
   * It is a request and not a protocol ping on purpose. A browser and React
   * Native can neither send a ping frame nor see one arrive, so a protocol
   * ping can serve the terminal and neither of the other two clients.
   *
   * A caller reads *any* answer as proof of life, including the
   * `unknown_method` a daemon too old to know this one gives back. See
   * `MachineClient`'s heartbeat, which is the only caller.
   */
  "ping": { params: Record<string, never>; result: null };
  "shell.snapshot": { params: Record<string, never>; result: ShellSnapshot };
  "shell.subscribe": { params: { afterSeq?: number }; result: { subscriptionId: string } };
  "thread.snapshot": {
    params: { threadId: ThreadId; limit?: number; beforeSeq?: number };
    result: ThreadSnapshot;
  };
  "thread.subscribe": {
    params: { threadId: ThreadId; afterSeq?: number };
    result: { subscriptionId: string };
  };
  "unsubscribe": { params: { subscriptionId: string }; result: null };
  /**
   * Open the thread's shell, on the daemon that holds the thread, and
   * subscribe this connection to it (#10).
   *
   * One shell per thread: a second open attaches to the one already running,
   * which is what makes `cd` and a `pnpm test` left running survive a reader
   * shutting the panel. The `scrollback` in the answer is what it has written
   * so far, so the panel paints the same screen it had.
   *
   * The socket is the whole gate, exactly as it is for `turn.send`: a client
   * that may tell an agent to run a command may run one itself. This is *not*
   * `secrets.env`, which answers over loopback only, because the value of a
   * secret must never leave the machine that holds it and a working directory
   * is not a secret.
   */
  "terminal.open": {
    params: { threadId: ThreadId; cols?: number; rows?: number };
    result: TerminalInfo & { subscriptionId: string };
  };
  /**
   * Send `data` to the shell.
   *
   * With the shell idle this is a command line, and the daemon runs it. With a
   * command running it is that command's standard input, so a script that asks
   * a question can be answered. The client says which it meant by waiting for
   * the `ran` event; the daemon decides, because the daemon is the only side
   * that knows for certain.
   */
  "terminal.input": { params: { terminalId: TerminalId; data: string }; result: null };
  /**
   * Interrupt what the shell is running, the way ctrl+c does.
   *
   * The signal goes to the process group of the running command and not to the
   * shell, so the shell survives it and keeps its directory. A shell with
   * nothing running is left alone.
   */
  "terminal.signal": { params: { terminalId: TerminalId; signal: TerminalSignal }; result: null };
  /**
   * Tell the shell how wide the panel is, as `COLUMNS` and `LINES`.
   *
   * There is no pty, so this cannot reach a command that is already running;
   * it reaches the next one. That is still worth doing — `git log --graph` and
   * every progress bar read those two variables — and it is the whole of what
   * a resize can mean without a pty.
   */
  "terminal.resize": { params: { terminalId: TerminalId; cols: number; rows: number }; result: null };
  /**
   * End the shell and forget its output. Shutting the panel does not do this;
   * only a reader asking for it does, because a shell is where their work is.
   */
  "terminal.close": { params: { terminalId: TerminalId }; result: null };
  /**
   * Run one command from the composer (`!ls`), in a pty, in the thread's
   * directory. The answer names the `shell` item that records it and the
   * stream its bytes arrive on, and subscribes this connection to that
   * stream. `terminal.input`, `terminal.signal`, `terminal.resize` and
   * `terminal.close` drive it as they drive the thread's shell.
   *
   * The socket is the whole gate, as it is for `terminal.open`.
   */
  "shell.run": {
    params: { threadId: ThreadId; command: string; cols?: number; rows?: number };
    result: { itemId: ItemId; terminalId: TerminalId; subscriptionId: string };
  };
  /**
   * Subscribe to a `!` command that is still running, for a client that
   * reconnected or that did not start it. The answer carries what the command
   * has written so far, so the panel paints the screen it has now.
   */
  "shell.attach": {
    params: { terminalId: TerminalId };
    result: { subscriptionId: string; scrollback: string; cols: number; rows: number };
  };
  "command": { params: CommandEnvelope; result: CommandAck };
  "thread.export": { params: { threadId: ThreadId }; result: ThreadExport };
  "thread.import": {
    /**
     * The destination: a project here, else the project here with the same
     * repository, else a clone of `url` made now. `url` falls back to the
     * remote the export names.
     */
    params: { export: ThreadExport; projectId?: ProjectId; url?: string };
    result: { threadId: ThreadId; projectId: ProjectId };
  };
  /**
   * The reads another machine keeps its copy with. They write nothing, and the
   * socket is their gate, as for `thread.snapshot`.
   */
  "sync.changes": { params: { since: number; store?: string }; result: SyncChanges };
  "sync.items": { params: { threadId: ThreadId; epoch?: string; cursor: number }; result: SyncPart };
  "sync.transcript": { params: { threadId: ThreadId; epoch?: string; cursor: number }; result: SyncPart };
  /** The machines this machine keeps a copy of, and how fresh each copy is. */
  "copy.status": { params: Record<string, never>; result: { enabled: boolean; sources: CopySource[] } };
  /** What a client paints for a machine that is away. */
  "copy.shell": { params: { machineId: MachineId }; result: CopyShell };
  /** `thread.snapshot`, read from the copy. */
  "copy.thread": { params: { machineId: MachineId; threadId: ThreadId; limit?: number; beforeSeq?: number }; result: ThreadSnapshot };
  /** Go on with a conversation here, from the copy. A second call answers the thread the first one made, and a conversation that another machine continued is refused by name. */
  "copy.continue": { params: { machineId: MachineId; threadId: ThreadId }; result: { threadId: ThreadId; projectId: ProjectId } };
  /** Drop the copy of a machine. The next sync makes it again while the machine is in the fleet. */
  "copy.forget": { params: { machineId: MachineId }; result: null };
  /** From a daemon to the machine it continued a conversation of: put yours away, unless it went on too. */
  "copy.settle": { params: { threadId: ThreadId; machineId: MachineId; newThreadId: ThreadId; seq: number; running: boolean }; result: CopySettleAnswer };
  "thread.markMoved": {
    params: { threadId: ThreadId; machineId: MachineId; newThreadId: ThreadId };
    result: null;
  };
  /**
   * The models that machine's Claude Code offers. The same list rides on
   * `MachineInfo.models`, so a client that holds the machine needs no call;
   * this is for one that does not, such as a script over the socket.
   */
  "models.list": { params: Record<string, never>; result: ModelChoice[] };
  /**
   * One directory under a thread's working directory, for the `@` menu. The
   * candidates are on the daemon's machine, so the client cannot read them
   * itself. `dir` is relative to that working directory and may not leave it;
   * `""` is the working directory itself. A directory that is not there
   * answers with no entries rather than an error, because the reader is part
   * way through typing its name.
   */
  "thread.listDir": {
    params: { threadId: ThreadId; dir: string };
    result: { dir: string; entries: PathEntry[]; truncated: boolean };
  };
  /**
   * One file out of a thread's working directory, as base64.
   *
   * `path` is relative to that working directory and may not leave it, which
   * is `thread.listDir`'s rule and the same one `safeSegments` holds for a
   * drop. A directory is refused by name rather than read.
   *
   * The socket is the whole gate, as it is for `terminal.open`: a client that
   * may open a shell in that directory may already read every file in it, and
   * covey has nothing to gain by making the small act harder than the large
   * one. This is *not* `secrets.env`, which answers over loopback alone,
   * because a value covey keeps for the reader is not a file the reader wrote.
   *
   * It is what lets an agent read the work of a thread on another machine of
   * the fleet: the daemon that holds the thread holds its files, and `covey
   * threads get` is the one caller.
   */
  "thread.readFile": {
    params: { threadId: ThreadId; path: string; maxBytes?: number };
    result: {
      /** The path as it was asked for. */
      path: string;
      /** The bytes, base64. Empty for an empty file. */
      bytes: string;
      /** What the whole file weighs, whatever came back. */
      size: number;
      /** True when the file is longer than what `bytes` carries. */
      truncated: boolean;
    };
  };
  /**
   * One file into the covey chat's own directory, for a move of the chat to
   * this machine (#270). The twin of `thread.readFile`: `path` is relative to
   * the chat's directory and may not leave it, and the bytes are base64 and
   * weigh no more than `MAX_THREAD_FILE_BYTES`. It answers only for a thread
   * of the chat project, because nothing else has a use for a write from
   * outside; an ordinary thread is refused by name. A file already there is
   * replaced. The socket is the gate, as it is for `thread.readFile`.
   */
  "chat.putFile": {
    params: { threadId: ThreadId; path: string; bytes: string };
    result: { path: string; size: number };
  };
  /**
   * The covey chat of this machine (#247): its project and its one live
   * thread, made on the first call. Every client calls this when the reader
   * selects the covey title row, so the daemon decides once what the chat is
   * and no client makes the project itself. A second call answers the same
   * thread, until the reader archives it; then the next call makes a new one.
   */
  /**
   * `setup` asks for the first-run chat (#252): when the chat is new, covey
   * writes the machine's setup checklist into it and, when Claude Code is
   * ready, starts a turn that asks the reader what to set up. The answer
   * then carries the rows it read, so the client need not read them again.
   */
  "chat.open": { params: { setup?: boolean }; result: { projectId: ProjectId; threadId: ThreadId; setup?: SetupRow[] } };
  /**
   * The chat about this machine's fleet, or about one project of it, made on
   * the first call. A method of its own and not a parameter of `chat.open`: a
   * daemon from before it would ignore the parameter and open the covey chat,
   * and here it answers `unknown method`, which a client reads as an update.
   */
  "chat.openScoped": { params: { projectId?: ProjectId }; result: { projectId: ProjectId; threadId: ThreadId } };
  /**
   * A fleet chat or a project chat arrives from another machine. `projectId`
   * is the project of *this* machine that a project chat is about. The covey
   * chat travels by `thread.import`, as it always did; this is a method of its
   * own so that an older daemon refuses it, and does not make an ordinary
   * project of it.
   */
  "chat.importScoped": { params: { export: ThreadExport; projectId?: ProjectId }; result: { threadId: ThreadId; projectId: ProjectId } };
  /** This machine's setup checklist (#252), read now. */
  "machine.setup": { params: Record<string, never>; result: { rows: SetupRow[] } };
  /**
   * One command of the admin tier, from the covey chat (#247). `covey admin`
   * is the one caller.
   *
   * Refused with code `forbidden` on a connection that did not claim the tier
   * at `hello`, and with code `unsupported` on a command that is not one of
   * `ADMIN_COMMANDS`. A command in `ADMIN_DESTRUCTIVE` waits on an approval in
   * the chat's conversation first, and is refused with code `denied` when the
   * reader says no.
   */
  "admin.command": { params: { command: Command }; result: { seq: number } };
  /**
   * Whether this connection holds the admin tier, refused with code
   * `forbidden` when it does not. `covey admin` asks first, so every verb —
   * the ones that only read as well — is refused by name in an ordinary thread.
   */
  "admin.check": { params: Record<string, never>; result: { ok: true } & Partial<AdminReach> };
  /**
   * Ask the reader before a delete on *another* machine of the fleet, in the
   * chat's own conversation, and answer when they do. Nothing is run here:
   * `covey admin --on` sends the delete to that machine itself once this
   * resolves. Admin tier only, like `admin.command`, and refused with code
   * `denied` when the reader says no or nobody answers.
   */
  "admin.ask": {
    /**
     * `grantMove` names the machine (`machineId`) the covey chat is to move to
     * (#270). When the reader says yes, the answer carries a one-time `token`
     * for that move, which `chat.moveToken` checks and uses.
     */
    params: { summary: string; command: Command; grantMove?: { to: MachineId }; details?: string };
    result: { ok: true; token?: string };
  };
  /**
   * The reader's yes to a move of the covey chat, kept as a token (#270).
   * `admin.ask` made it, for one chat thread and one target, and it expires
   * after `CHAT_MOVE_TOKEN_MS`. Without `delete` the token is only checked, so
   * the background step is refused before it copies anything. With `delete`
   * the token is used up and the daemon deletes the chat project it names: the
   * last step of the move. A token missing, unknown, used, expired or made
   * for another target is refused by name. The token is the whole gate, so the
   * call is not admin-only: the background step holds no admin tier.
   */
  "chat.moveToken": { params: { token: string; to: MachineId; delete?: boolean }; result: { ok: true } };
  /**
   * The extensions this machine holds (#248), with the state of each. Reads
   * the files, so `state` is true now and not as of the last save.
   */
  "extension.list": { params: Record<string, never>; result: { extensions: ExtensionInfo[] } };
  /**
   * Try the forge of a thread's project (#251, step 2). With no `verb`, every
   * read verb runs against the thread's own branch, pull request and issue,
   * and each answer is checked against its schema. With a `verb`, that one
   * read runs with `args`. A write verb is never run: the report only says
   * whether the preset gives it.
   */
  /**
   * The journal of events (#251, step 3), newest first. It reads and never
   * writes, and the socket is its whole gate, as it is for `forge.test`.
   */
  /** The panels of this machine, as the last `panel.updated` push said them (#249). Reads only. */
  "panel.list": { params: Record<string, never>; result: { panels: PanelView[] } };
  "events.list": { params: EventsQuery; result: { events: JournalEntry[] } };
  /**
   * The shared folders of a machine: plain directories outside every
   * repository, for the threads of one project, one fleet, or all of covey.
   * `threadId` or `projectId` adds the project's own folder to the list. The
   * socket is the gate, as for `thread.readFile`: a client that may open a
   * shell here may already read and write these files.
   */
  "shared.folders": { params: { threadId?: ThreadId; projectId?: ProjectId }; result: { folders: SharedFolder[] } };
  /** Every file of one shared folder with its hash, and what this machine and `peer` agreed on last. */
  "shared.manifest": { params: SharedRef & { peer: MachineId }; result: SharedManifest };
  /** One whole file, as base64. A file over `MAX_SHARED_FILE_BYTES` is refused. */
  "shared.read": { params: SharedRef & { path: string }; result: { bytes: string; hash: string; executable: boolean } };
  /**
   * Write one file, or delete it when `bytes` is null. `expect` is the hash
   * that the caller read, or null for no file. The daemon refuses the write
   * when the file is another one by now, so a sync never replaces an edit
   * that it did not see.
   */
  "shared.write": { params: SharedRef & { path: string; bytes: string | null; executable?: boolean; expect: string | null }; result: null };
  /** Record what this machine and `peer` hold in common after a sync. It replaces the record that the manifest with `state` gave, and no newer one. */
  "shared.agree": { params: SharedRef & { peer: MachineId; agreed: Record<string, string>; state: string }; result: null };
  /**
   * `covey decide` (#313): ask the machine's decision model typed questions
   * about a state. The daemon holds the key and calls the host; the caller
   * gets the answers and never the key. The socket is the gate, as for
   * `events.list`. `threadId` names the project whose secret may hold the key.
   */
  "decision.ask": { params: { threadId?: string; state: unknown; questions: Record<string, DecisionQuestion> }; result: DecisionReport };
  /**
   * `covey rule test` (#251, step 4): which rules match one event and which
   * actions would run. It runs nothing.
   */
  "rule.test": { params: { threadId: string; event: { kind: string; data?: Record<string, unknown> } }; result: RuleTestReport };
  "forge.test": { params: { threadId: string; verb?: string; args?: Record<string, unknown>; pr?: number; issue?: number; branch?: string }; result: ForgeTestReport };
  /**
   * Record an extension directory as a set at a scope. A write is a
   * compare-and-set: `rev` is the revision the writer read, or `null` to make
   * the set. A machine that holds another revision refuses with code
   * `conflict` and names it, so two edits never overwrite each other unseen.
   * The files already stand in `<COVEY_HOME>/extensions/<name>/`; this takes
   * their hash. A save that changes nothing leaves the revision alone.
   */
  "extension.save": { params: { name: string; scope: ExtensionScope; rev: number | null }; result: ExtensionInfo };
  /**
   * Approve what is in the directory now. The daemon hashes its own files and
   * records the approval only when the hash equals `hash` and the set is at
   * `rev`. From a connection that names a thread this is the covey chat's
   * (admin tier), and it asks the reader in the conversation first.
   */
  "extension.approve": { params: { name: string; hash: string; rev: number }; result: ExtensionInfo };
  /** Switch an approved extension off. It keeps its files and approval, runs nothing, and asks nobody. */
  "extension.disable": { params: { name: string }; result: ExtensionInfo };
  /** Switch it on at the approved hash. From a thread's connection it asks the reader first. */
  "extension.enable": { params: { name: string }; result: ExtensionInfo };
  /** Forget an extension and take its directory away. Admin tier from a thread, and asks the reader first. */
  "extension.remove": { params: { name: string; rev: number }; result: { ok: true } };
  /**
   * The files of one extension, as base64, with its scope and rev (#248, step
   * 1b). `covey admin extension put` and `sync` read the source with this and
   * write the target with `extension.put`. The values of secrets are not in
   * it: they live in the database, and a value never leaves its machine.
   */
  "extension.export": { params: { name: string }; result: ExtensionBundle };
  /**
   * Write an extension's files, scope and rev from another machine. A
   * compare-and-set: `rev` is the rev this machine held when the writer read
   * it (`null` for none), and another rev is refused by name. `bundle.rev`
   * becomes the rev here, so the machines of a fleet can be compared, and a
   * put that would lower the rev is refused. A put approves nothing: the
   * approval stays what it was, and a changed file suspends it as usual.
   */
  "extension.put": { params: { bundle: ExtensionBundle; rev: number | null; owner?: ExtensionOwner }; result: ExtensionInfo };
  /** Move the owner of an extension's sources (#248, step 5): an act of the reader, never of covey. */
  "extension.setOwner": { params: { name: string; owner: ExtensionOwner }; result: ExtensionInfo };
  /** Live branch state, asked for when offering where a new thread should run. */
  "project.git": { params: { projectId: ProjectId }; result: ProjectGit };
  /**
   * The names of the secrets in force, and where each comes from (#126). Give
   * `threadId` for the thread's whole environment — its project's names with
   * the thread's own on top — or `projectId` for a project's alone.
   *
   * No value comes back, from any connection. This is the call `covey env`
   * makes, and the one an agent reads. `machine: true` lists the machine
   * secrets of extensions (#248), which no thread's environment holds.
   */
  "secrets.list": {
    params: { threadId?: ThreadId; projectId?: ProjectId; machine?: true };
    result: { secrets: SecretEntry[] };
  };
  /**
   * Turn a recording into words (#180).
   *
   * The device records, the phone carries the bytes, and the *daemon* writes
   * out the words. It is the daemon's job for three reasons. The key that
   * reaches a transcription service is a secret, and covey keeps secrets on the
   * machine that runs the work and never on a phone. The choice of service can
   * then change without a new app, which matters because an app changes only by
   * somebody installing one. And the TUI and the web client get dictation from
   * the same call.
   *
   * `audio` is base64. `ima-adpcm` is what the device sends — four bits a
   * sample, which is the only reason an utterance fits in the radio time
   * Bluetooth Low Energy has — and `pcm16` is for a caller that already has
   * samples. Either way the daemon decodes with `@covey/client`'s own decoder,
   * so the device's format is read by the same code that wrote it.
   *
   * `samples` is what the recorder actually recorded. A block of ADPCM is a
   * fixed 505 samples and a reader lets go of the button whenever they like, so
   * the last block is padded; without this count the service is handed up to
   * 31 ms of sound nobody made at the end of every sentence.
   *
   * The daemon answers `unavailable` when no service is set up, which is the
   * client's signal to fall back to whatever it can do itself rather than to
   * tell the reader covey is broken.
   */
  /**
   * Run an action an agent's reply offered (#277), after the reader clicked it
   * and a client asked them. `action` is the id in `covey:run/<id>`; the daemon
   * finds the command in an approved extension that reaches the thread's
   * project, and nothing the reply says reaches it. Refused from a connection
   * that names a thread, as a delete is: an agent must not click for the reader.
   */
  "action.run": {
    params: { threadId: string; action: string };
    result: { extension: string; label: string; output: string };
  };
  "transcribe": {
    params: {
      audio: string;
      codec: "ima-adpcm" | "pcm16";
      sampleRate: number;
      samples: number;
      /** `ima-adpcm` only. Bytes in one block; the decoder needs it. */
      blockBytes?: number;
    };
    result: {
      text: string;
      /** How long the recording was, by its samples rather than by a clock. */
      durationMs: number;
      /** What wrote the words, for a line in the settings screen. */
      backend: string;
    };
  };
  /**
   * The environment of one thread, values and all, for `covey env exec`.
   *
   * Loopback only. A connection from anywhere else is refused with code
   * `forbidden`, however good its token: a value belongs to the machine that
   * runs the work, and a remote client has no use for one.
   */
  "secrets.env": { params: { threadId: ThreadId }; result: { env: Record<string, string> } };
  /**
   * Put files in a thread's conversation (#160), for `covey show`.
   *
   * The daemon copies each one into the thread's file store and writes one
   * note that carries them, so every client can load them from that machine's
   * `/file` route: inline on a phone, and a link to a browser in the TUI.
   *
   * Loopback only, and for the same reason as `secrets.env`: `path` names a
   * file on the daemon's machine, so only something on that machine can name
   * one. A connection from anywhere else is refused with code `forbidden`.
   *
   * `text` is one line saying what the files show, and may be empty.
   */
  "thread.showFiles": {
    params: { threadId: ThreadId; text?: string; files: { name: string; path: string }[] };
    result: { files: { name: string; path: string }[] };
  };
  /** Full patch for a turn; `turnId` omitted = latest turn with a diff. */
  "turn.diff": { params: { threadId: ThreadId; turnId?: TurnId }; result: TurnDiff | null };
  /**
   * Token and estimated-cost totals for turns that ended inside a window.
   * Every machine answers for the turns it ran, so the TUI asks them all.
   */
  "usage.report": { params: UsageQuery; result: UsageReport };
  /** What the daemon is running: checkout, branch, commit. Read on demand. */
  "machine.source": { params: Record<string, never>; result: MachineSource };
  /** The token and the addresses of this daemon, for a client that has one address and wants the others. */
  "machine.access": { params: Record<string, never>; result: MachineAccess };
  /** A daemon puts a spawned thread's request in its supervisor's thread on this machine (#306). */
  "ask.relay": { params: AskRelay; result: AskRelayAnswer };
  "checkIn.relay": { params: CheckInRelay; result: AskRelayAnswer };
  /**
   * Give this machine a new token, close every socket the old one let in, and
   * answer the new token (#319). From this machine only. A connection that
   * names a thread is refused, except the covey chat, which asks the reader
   * first. `covey token rotate` puts the answer into the peer list of every
   * other machine, and prints none of it.
   */
  "machine.rotateToken": { params: Record<string, never>; result: { token: string } };
  /**
   * Pull, reinstall if the lockfile moved, rebuild, and (unless `restart` is
   * false) restart the daemon. Returns as soon as the run starts; progress
   * arrives as `machine.update` pushes. A second call while one is running
   * returns the run in flight.
   */
  "machine.update": { params: { restart?: boolean }; result: MachineUpdate };
  /**
   * Build the Android app from the code this machine holds, so `/apk` hands
   * over the current one (#185). Returns as soon as the run starts; progress
   * arrives as `machine.appBuild` pushes. A second call while one is running
   * returns the run in flight rather than starting a second gradle.
   *
   * A machine update does not do this: it runs `git pull`, `pnpm install` and
   * `pnpm run build`, and none of those reach `mobile/`.
   */
  "machine.buildApp": { params: Record<string, never>; result: AppBuildRun };
  /**
   * Run this `claude` on this machine from the next session on. `path` is an
   * absolute path, or `null` for the first `claude` covey finds. No restart:
   * covey finds the `claude` again for every session.
   */
  "machine.setClaude": { params: { path: string | null }; result: ClaudeInstall };
  /**
   * Run `claude update` with the `claude` this machine runs. Returns as soon
   * as the run starts; progress arrives as `machine.claudeInstall` pushes. A
   * second call while one runs returns the run in flight.
   */
  "machine.updateClaude": { params: Record<string, never>; result: ClaudeInstallRun };
  /**
   * The `claude` this machine runs, with `found` filled in: every `claude` on
   * the machine and the version each one reports. Read on demand, because each
   * version is a process to run.
   */
  "machine.claudeVersions": { params: Record<string, never>; result: ClaudeInstall };
  /** Restart the daemon without updating. `pid` is the process that will exit. */
  "machine.restart": { params: Record<string, never>; result: { pid: number } };
  /**
   * Read issues for a run's task list, with `gh` in the project's checkout.
   * `error` says why the list is short — no `gh`, no login, no such issue —
   * rather than failing the whole call, because one bad number must not cost
   * the operator the other nineteen.
   */
  "run.issues": {
    params: { projectId: ProjectId; numbers: number[] };
    result: { issues: RunIssue[]; error: string | null };
  };
  /**
   * The repositories the user on this machine can reach, through `gh`: their
   * own, and those of every organisation they belong to. Newest push first.
   * `error` names a `gh` that is missing or not logged in; the list is then
   * what could be read, which may be nothing.
   */
  "repos.list": { params: Record<string, never>; result: { repos: RepoInfo[]; error: string | null } };
  /**
   * The branches of a repository at `url`, read with `git ls-remote` on this
   * machine, so the credentials are the ones a clone would use. `defaultBranch`
   * is the branch the remote's `HEAD` names. `error` names a remote that
   * could not be read; the list is then empty.
   */
  "repos.branches": { params: { url: string }; result: RemoteBranches };
  /**
   * Make a repository on GitHub with `gh repo create`, and answer with the URL
   * to clone it from. The one write `gh` does outside a run's merge. `name`
   * is `name` or `owner/name`; without an owner it is the user's own.
   */
  "repos.create": {
    params: {
      name: string;
      visibility: "private" | "public";
      description?: string;
      /** Make it with no README, for `project.makeGit`: the project's own
       *  directory is the first commit, and a README would be a commit the
       *  push has to be reconciled with. */
      empty?: boolean;
    };
    result: { nameWithOwner: string; cloneUrl: string };
  };
  /**
   * The pull request for a member's branch, read with `gh` on the machine that
   * holds the branch. Identity and state only — whether it *may merge*, and in
   * what order, is issue #45.
   */
  "run.pullRequest": { params: { threadId: ThreadId }; result: RunPullRequest | null };
  /**
   * Open a pull request for a thread's branch, on the daemon that holds the
   * branch: it pushes the branch, runs `gh pr create`, records the number on
   * the thread and starts the watch. When the thread took an issue and the
   * body does not name it, `Closes #N` is added to the body.
   *
   * A `gh` write beside a run's merge, `repos.create` and
   * `thread.commentPullRequest`. `maxRounds` bounds the loop: how many turns
   * the watch may send that ask for more work before it ends in `blocked`.
   *
   * `attachments` are uploaded first, as user attachments, and their URLs go
   * into the body (#105): where a `{{attach:NAME}}` stands, else at the end.
   * A file GitHub would not render, a file over the plan's cap, or an upload
   * GitHub refuses is an error before the push, so nothing is left behind.
   */
  "thread.openPullRequest": {
    params: {
      threadId: ThreadId; title: string; body?: string; draft?: boolean; maxRounds?: number;
      /** Who merges. Omitted = `manual`. */
      merge?: MergePolicy;
      /** How the daemon merges under `auto`. Omitted = `merge`. */
      mergeMethod?: MergeMethod;
      attachments?: PullRequestAttachment[];
      /**
       * How many automated reviewers to start on the pull request. Omitted = one;
       * `0` = none. Each is a thread of its own, so a caller that wants no
       * review has to say so, and a caller that wants two says two.
       */
      reviews?: number;
    };
    result: { number: number; url: string; reviewers: ThreadId[] };
  };
  /**
   * Start automated reviewers on the pull request a thread already opened or
   * watches, on the daemon that holds the branch. Each reviewer is a thread of
   * its own: a worktree at the pull request's head, a `reviewer` watch on the
   * same number, and a brief that tells it what it is for. The count adds to
   * the reviewers the pull request already has, and raises what it requires.
   *
   * `thread.openPullRequest` does this itself, so this is for a pull request
   * that has run out of reviewers or was opened with none.
   */
  "thread.requestReview": {
    params: { threadId: ThreadId; count?: number };
    result: { number: number; reviewers: ThreadId[]; required: number };
  };
  /**
   * One reviewer's verdict, from the review thread itself. The daemon puts the
   * words on the pull request as a comment, with the tagline that says a
   * machine wrote them, and records the verdict on the author's watch.
   *
   * `approve` ends the review: the thread is archived, and the author hears
   * that the pull request is one sign-off closer to ready. `changes` keeps the
   * thread alive to read the author's answer, and holds the merge until the
   * reviewer is satisfied. Refused on a thread that reviews nothing.
   */
  "thread.reviewDecide": {
    params: { threadId: ThreadId; verdict: "approve" | "changes"; body?: string; attachments?: PullRequestAttachment[] };
    result: { number: number; url: string; state: ReviewerState; signedOff: number; required: number };
  };
  /**
   * Leave a comment on the thread's pull request, with the same attachment
   * rules as `thread.openPullRequest`. The pull request is the one the thread
   * opened or watches. A comment needs a body or at least one attachment.
   */
  "thread.commentPullRequest": {
    params: { threadId: ThreadId; body?: string; attachments?: PullRequestAttachment[] };
    result: { number: number; url: string };
  };
  /**
   * One issue or one pull request of a project, by number, read with `gh` in
   * the project's checkout on this machine (#108). The number decides which:
   * GitHub numbers the two in one space. A number that names neither is
   * `not_found`.
   */
  "github.item": { params: { projectId: ProjectId; number: number }; result: GitHubItem };
  /**
   * Do one thing to an issue or a pull request, as the person at the client
   * (#108): review, comment, merge, close or reopen. Each is a `gh` write on a
   * host built for that one write and nothing else. The daemon answers with
   * the item read again after the act. A thread that opened or watches the
   * pull request gets a note, and the watch reports the rest.
   */
  "github.act": { params: { projectId: ProjectId; number: number; action: GitHubAction }; result: GitHubItem };
  /**
   * The gate for one member, read on the machine that holds its branch.
   *
   * The daemon reads `turnRunning` from the thread itself, so a client cannot
   * say the member is idle and merge under a running turn. The caller passes
   * the evidence, which lives in the run record on the operator's daemon.
   */
  "run.gate": {
    params: { threadId: ThreadId; label: string; state: RunMemberState; evidence: RegressionEvidence | null };
    result: GateVerdict;
  };
  /** The size and the files of a member's branch, which the merge queue orders on. */
  "run.memberDiff": { params: { threadId: ThreadId }; result: MemberDiff | null };
  /**
   * The merge order for a whole run: serial, largest diff first, with the brief
   * for each member. Pure, and answered by the daemon that stores the run, so
   * there is one implementation of the order and not one per client.
   */
  "run.queue": { params: { entries: QueueEntryWire[] }; result: QueuePosition[] };
  /**
   * Merge one member. The gate is read fresh here, not taken from an older
   * verdict, and the audit runs straight after. `merged: false` comes back with
   * the refusals, which the operator forwards to the member unchanged.
   *
   * One party merges: a caller without `integrator` is refused whatever the
   * gate says.
   */
  "run.merge": {
    params: {
      threadId: ThreadId;
      label: string;
      state: RunMemberState;
      evidence: RegressionEvidence | null;
      actor: MergeParty;
      method?: "merge" | "squash" | "rebase";
      /** The queue, so a merge out of order is refused rather than taken. */
      queue?: QueuePosition[];
    };
    result: { merged: boolean; verdict: GateVerdict; audit: AuditFinding[] };
  };
  /**
   * `git rev-list origin/<base>..origin/<branch>` for one merged member.
   *
   * One line of shell that would have caught a real loss: a member pushed 211
   * lines to a branch whose pull request had already merged, and nothing saw it.
   */
  "run.audit": { params: { threadId: ThreadId; label: string }; result: AuditFinding | null };
}

/** One member's entry in the merge queue, as it crosses the wire. */
export interface QueueEntryWire {
  member: RunMemberRef;
  diff: MemberDiff;
}

export type RpcMethodName = keyof RpcMethods;

export type RpcRequest<M extends RpcMethodName = RpcMethodName> = {
  id: number;
  method: M;
  params: RpcMethods[M]["params"];
};

export type RpcResponse<M extends RpcMethodName = RpcMethodName> =
  | { id: number; ok: true; result: RpcMethods[M]["result"] }
  | { id: number; ok: false; error: { code: string; message: string } };

export type PushMessage =
  | { push: "shell"; subscriptionId: string; event: ShellEvent }
  | { push: "shell.synchronized"; subscriptionId: string }
  | { push: "thread"; subscriptionId: string; threadId: ThreadId; event: ThreadEvent }
  | { push: "thread.synchronized"; subscriptionId: string; threadId: ThreadId }
  /** Bytes and verdicts from a thread's shell (#10). No seq and no replay:
   *  a stream is not a timeline, and `terminal.open` hands back the scrollback. */
  | { push: "terminal"; subscriptionId: string; terminalId: TerminalId; event: TerminalEvent }
  /** Update progress. Broadcast to every client — an update affects them all. */
  | { push: "machine.update"; update: MachineUpdate }
  /** App build progress. Broadcast for the same reason an update is: one
   *  machine builds one app, and every client of it is watching the one row. */
  | { push: "machine.appBuild"; run: AppBuildRun }
  /** Claude Code install progress. Broadcast for the reason an update is: it
   *  changes what every thread on the machine runs, and ends in a restart. */
  | { push: "machine.claudeInstall"; run: ClaudeInstallRun }
  /** Every panel this machine holds, whole (#249). A client that connects is sent it once, and then at each change; a panel that went away is a list without it. */
  | { push: "panel.updated"; panels: PanelView[] };

export type WireFromClient = RpcRequest;
export type WireFromDaemon = RpcResponse | PushMessage;

export function isPush(m: WireFromDaemon): m is PushMessage {
  return "push" in m;
}

// ---------------------------------------------------------------------------
// Client-side saved machine config (lives in the TUI's config file)
// ---------------------------------------------------------------------------

export interface SavedMachine {
  /** Label shown in the sidebar. */
  name: string;
  /** ws://host:port — host may be a tailnet ip or MagicDNS name. */
  url: string;
  /** Optional shared token for non-tailscale connections. */
  token?: string;
  /** Filled in after first successful hello. */
  machineId?: MachineId;
  /**
   * The fleet this machine last said it was in. A cache, not the truth: the
   * machine declares its own fleet (`MachineSettings.fleet`), and this is what
   * keeps an offline machine in the fleet the reader put it in instead of
   * dropping it into the default one until it answers.
   */
  fleet?: string;
}

/**
 * The fallback model list, used only when a machine cannot say its own.
 *
 * The real list comes from the Claude Code on that machine and arrives as
 * `MachineInfo.models`, so a new model needs no covey release. This list is
 * what a client shows for a daemon too old to send one, and for the moment
 * before the first read answers. It is aliases on purpose: an alias names the
 * newest model of its family, so it stays right for longer than a wire id.
 */
export const KNOWN_MODELS: ModelChoice[] = [
  { id: "fable", label: "Fable" },
  { id: "opus", label: "Opus" },
  { id: "sonnet", label: "Sonnet" },
  { id: "haiku", label: "Haiku" },
];

/**
 * Whether `id` is the model this row stands for.
 *
 * A row matches what it resolves to as well as its own id, because covey may
 * hold a wire id from before the machine offered aliases: a thread pinned to
 * `claude-sonnet-5` is on the row named `sonnet`, and a picker that does not
 * say so leaves the reader looking for a model that is already in force.
 */
export function modelIsCurrent(m: ModelChoice, id: string | null | undefined): boolean {
  if (!id) return false;
  return m.id === id || m.resolved === id;
}

/** Where the model a thread runs comes from. `null` is Claude Code's own default. */
export type ModelSource = "thread" | "project" | "machine" | null;

/**
 * The model a thread runs, and which choice decided it: the thread's own, else
 * its project's, else its machine's, else Claude Code's own default.
 *
 * The narrowest choice wins. A wider choice made later takes the narrower ones
 * back (`model.apply`), so "narrowest wins" and "newest wins" agree. The
 * daemon reads this when a session starts and never copies the answer onto
 * the thread, or a default changed later would never reach it.
 */
export function threadModel(
  thread: { model: string | null } | null | undefined,
  project?: { defaultModel?: string | null } | null,
  machine?: { defaultModel?: string | null } | null,
): { model: string | null; from: ModelSource } {
  if (thread?.model) return { model: thread.model, from: "thread" };
  if (project?.defaultModel) return { model: project.defaultModel, from: "project" };
  if (machine?.defaultModel) return { model: machine.defaultModel, from: "machine" };
  return { model: null, from: null };
}

/**
 * Which model a row is, in as few words as Claude Code gives.
 *
 * Claude Code writes the description in two forms. The "Default" row reads
 * `Opus 5.5 · Best for everyday, complex tasks`: the version, then the blurb.
 * The other rows read `For complex work and everyday tasks` and carry the
 * version in `label` (`Opus 5.5`). So the version is the part before ` · `
 * when the description has one, and else the label. The "Default" row has
 * no model name in its label, so it gives "" when its description has no
 * version, and the caller says where the model comes from instead.
 */
export function modelVersion(m: ModelChoice | undefined): string {
  if (!m) return "";
  const parts = m.description?.split(" · ") ?? [];
  if (parts.length > 1 && parts[0]!.trim()) return parts[0]!.trim();
  return m.id === "" ? "" : m.label.trim();
}

/**
 * The model that Claude Code's own default runs, in the words of the picker
 * (#325). The row it resolves to gives the name, because the text of the
 * "Default" row changes between versions of Claude Code: one wrote
 * `Use the default model (currently Opus 5.5)`, and that text in a title read
 * as a label. "" when nothing names the model.
 */
export function defaultModelName(def: ModelChoice | undefined, models: ModelChoice[]): string {
  if (!def) return "";
  const row = models.find((m) => m.id !== "" && modelIsCurrent(m, def.resolved));
  const named = modelVersion(row);
  if (named) return named;
  const currently = /\(currently ([^)]+)\)/.exec(def.description ?? "")?.[1]?.trim();
  return currently || modelVersion(def);
}

/**
 * The words for a model id, from the list the machine sent.
 *
 * A row matches on `id` or on what it resolves to, because covey may hold a
 * wire id from before the machine offered aliases. An id no list knows is
 * shown as itself — a model the user pinned by hand is still a model.
 */
export function modelLabel(id: string | null | undefined, models?: ModelChoice[]): string {
  if (!id) return "From Claude settings";
  const rows = models?.length ? models : KNOWN_MODELS;
  const row = rows.find((m) => m.id === id) ?? rows.find((m) => modelIsCurrent(m, id));
  return row?.label ?? id;
}

// ---------------------------------------------------------------------------
// Integration of a run: gates, the conflict queue, and the audit
// ---------------------------------------------------------------------------
//
// A run dispatches work (#44); these types describe what happens when the work
// comes back. The rules come from a real run of fifteen agents on 2026-09-16:
//
//  - A green check is not the gate. A check is green against the base it ran
//    on, and that base moves. A pending check and a stale check are both a
//    refusal.
//  - A test that exists is not the gate. The gate is the evidence that the
//    member reverted the fix and watched the test fail.
//  - File overlap is a hint about a conflict. It is never the answer.
//  - One party merges. A member never gets push rights to the base branch.

/**
 * The little of a run member that the gate, the queue and the audit read.
 *
 * It is a view of `RunMember`, not a second model: `memberRef` in the daemon
 * builds one. The only field that is not on `RunMember` is `turnRunning`,
 * which belongs to the member's thread rather than to the member.
 */
export interface RunMemberRef {
  /** `RunMember.id`. */
  memberId: string;
  /** Short human label, e.g. `#20 wheel scroll`. It goes in the queue brief. */
  label: string;
  threadId: ThreadId | null;
  machineId: MachineId | null;
  /** The branch the member pushes to. The gate and the audit both key on it. */
  branch: string;
  /** The pull request number, or null before the member opens one. */
  pullRequest: number | null;
  /**
   * True while the member's thread runs a turn. A run owns the map from thread
   * to branch, so it can answer this; the integration half only reads it.
   */
  turnRunning: boolean;
  state: RunMemberState;
}

/** One check on a pull request, flattened from `gh pr view --json statusCheckRollup`. */
export interface CheckSummary {
  name: string;
  /** The workflow that owns the check, e.g. `ci`. Null for a status context. */
  workflow: string | null;
  state: CheckState;
  /**
   * When the check started, ISO 8601. The staleness test reads this field: a
   * check that started before the current base head landed did not include it.
   */
  startedAt: string | null;
  url: string | null;
}

/** `neutral` covers a skipped or cancelled check: it neither passes nor fails. */
export type CheckState = "success" | "failure" | "pending" | "neutral";

/**
 * The state of the checks as a gate reads them.
 *  - `passing`  — every check succeeded, and each one ran against the current base head.
 *  - `pending`  — a check has not finished. This is a refusal, not a pass.
 *  - `failing`  — a check failed.
 *  - `stale`    — every check succeeded, but against a base that has since moved.
 *  - `absent`   — no check proved anything.
 */
export type CiState = "passing" | "pending" | "failing" | "stale" | "absent";

/** The commit at the tip of the base branch, and when it landed there. */
export interface BaseHead {
  oid: string;
  /** ISO 8601. A check that started before this time did not test this commit. */
  committedAt: string;
}

/**
 * The evidence that a member's test bites. A machine cannot judge a test, so
 * the member records what it did: it reverted the fix, ran the test, and kept
 * the failure verbatim. The failure text is the whole value of this record.
 */
export interface RegressionEvidence {
  /** What the member reverted, e.g. `the guard in sidebar.ts:112`. */
  reverted: string;
  /** The test that failed once the fix was gone. */
  test: string;
  /** The failure, copied from the test run. Empty text proves nothing. */
  failure: string;
  recordedAt: string;
  /** The thread that recorded it, so a reader can trace it back. */
  recordedBy?: string;
}

export type GateRefusalCode =
  | "ci-failing"
  | "ci-pending"
  | "ci-stale"
  | "ci-absent"
  | "merge-conflict"
  | "pr-draft"
  | "pr-missing"
  | "turn-running"
  | "no-evidence"
  | "evidence-proves-nothing"
  | "withdrawn"
  | "not-the-merge-party";

export interface GateRefusal {
  code: GateRefusalCode;
  /** One sentence for the operator, with the fact that caused the refusal. */
  message: string;
}

/** What the gate decides about one member. `ok` is true only with no refusals. */
export interface GateVerdict {
  memberId: string;
  branch: string;
  ok: boolean;
  ci: CiState;
  checks: CheckSummary[];
  /** Every reason to refuse, not the first one. The operator fixes them together. */
  refusals: GateRefusal[];
  evidence: RegressionEvidence | null;
}

/** The size and reach of one member's change, for the conflict queue. */
export interface MemberDiff {
  branch: string;
  additions: number;
  deletions: number;
  /** Every path the branch touches, as `gh pr view --json files` reports it. */
  files: string[];
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** `CLEAN`, `BEHIND`, `DIRTY`, `UNSTABLE`, `BLOCKED`, `DRAFT`, `UNKNOWN`. */
  mergeStateStatus: string;
}

/** A member that lands earlier and touches a file this member also touches. */
export interface QueueCollision {
  branch: string;
  label: string;
  files: string[];
}

/** One member's place in the merge queue, and the brief the run sends it. */
export interface QueuePosition {
  memberId: string;
  branch: string;
  label: string;
  /** 1 is the first merge. Largest diff first. */
  position: number;
  total: number;
  /** additions + deletions, the cost of a re-merge. */
  size: number;
  /** Members ahead of this one that share a file with it. A hint, not the answer. */
  meets: QueueCollision[];
  /** The message to send to the member. It names the files and the caution. */
  brief: string;
}

/** A merged member whose branch still holds commits that the base branch lacks. */
export interface AuditFinding {
  memberId: string;
  branch: string;
  /** The commits that `origin/<base>..origin/<branch>` reports. */
  commits: { sha: string; subject: string }[];
  message: string;
}

/**
 * Who may merge. One party merges and the members never do, so a merge takes a
 * party with `integrator` set. Fifteen agents with push rights to one branch is
 * a worse problem than the one a run solves.
 */
export interface MergeParty {
  id: string;
  integrator: boolean;
}

export * from "./events.js";
export * from "./panels.js";
