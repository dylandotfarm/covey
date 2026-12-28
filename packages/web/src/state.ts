/**
 * What the page knows, and how a daemon's events change it.
 *
 * This file has no DOM in it, so node can test it. The fold is the same one
 * the TUI store does: a project, a thread and a timeline item each arrive
 * whole under a stable id, and the newest copy replaces the old one. There is
 * no delta channel, and that is what makes a reconnect free — the subscription
 * replays what the phone slept through, and the replay folds in exactly as a
 * live event would.
 *
 * The page dials more than one daemon. The one that served the page is the
 * primary; it names the others in `machine.access`. Each daemon has a slot,
 * and a thread on screen is named by its machine and its id.
 */
import {
  DEFAULT_LOD, KNOWN_MODELS, isChatProject, modelIsCurrent, modelLabel, defaultModelName, threadAwaitsSupervisor, threadIsBusy, threadModel, threadShownStatus, threadIsFinished, threadIsHidden, threadOnLimit, threadOnTimer, threadReviewing, type Lod,
  type AppBuildRun, type GitHubAction, type GitHubItem, type GitHubPullRequest, type MachineAccess, type MachineInfo, type MachineSettings, type MachineUpdate, type ModelChoice, type PermissionMode, type Project, type ShellEvent, type ShellSnapshot, type SlashCommandInfo, type Thread, type ThreadEvent,
  type PanelPlace, type PanelView, type ThreadSnapshot, type TimelineItem, type WebAddress, isImageMime, type Attachment,
} from "@covey/protocol";
import { Outbox, mergeDraft, sendableAttachments, unsentLine, uuid, withLocal, type LocalMessage } from "@covey/client";
import { DECISION_HOSTS, DEFAULT_FLEET, findReferences, forgeForms, liveActions, referenceForms, type LinkForm, type ReferenceHit, cleanFleet, chatAwayError, chatName, chatOfflineError, chatProjectOf, chatTarget, chatThreadOf, type ChatScope, decisionRows, thresholdChoices, extensionNotes, fleetKey, fleetOf, fleetScope, idleChoices, idleValueLabel, keepTagged, limitLine, liveChoices, liveValueLabel, projectPool, sortFleets, timelineRows, timerLine, type BudgetChoice, type LiveAction, type ChatMachine, type ConnState, type HeldCopy, type MachinePanels, type TaggedAttachment, type TimelineRow } from "@covey/client";

/** Beside the state, so the phone gets it from this package's one entry and Metro bundles one copy of both. */
export { CopyDesk } from "./copies.js";

export interface MachineSlot {
  /** The `ws://` URL the page dials. */
  key: string;
  name: string;
  conn: ConnState;
  connError: string | null;
  info: MachineInfo | null;
  projects: Map<string, Project>;
  threads: Map<string, Thread>;
  /** The daemon that served the page. Its peer list names the others. */
  primary: boolean;
  /**
   * The fleet this machine last said it was in, or undefined for the default
   * one.
   *
   * A cache and nothing more: `machineFleet` reads the machine's own answer
   * first. It is what holds a machine that is away in its own fleet instead of
   * dropping it into the default one, which is most of what a reader sees of a
   * machine they are not using. The app keeps it across launches for the
   * machines a person typed in (`SavedMachine.fleet`), the way the TUI does.
   */
  fleet?: string;
  /** Which machine this is, as the peer list named it, for one that never answered this client. */
  machineId?: string;
  /** The copy of this machine that another one holds, while this one is away. */
  copy?: HeldCopy;
  /** The update in flight on that machine, or the last one it reported. */
  update: MachineUpdate | null;
  /** The app build in flight on that machine, or the last one it reported (#185). */
  appBuild: AppBuildRun | null;
  /** Every panel that machine holds, as its last `panel.updated` said (#249). */
  panels?: PanelView[];
  /**
   * The token this machine's addresses need, when they need one. The socket
   * takes it at the dial; `/file` and `/media` take it on the URL, because an
   * `<img>` carries no header (#135).
   */
  token?: string;
}

export interface View {
  machine: string;
  threadId: string;
  thread: Thread | null;
  items: Map<string, TimelineItem>;
  /** The highest event seq folded in, so a resubscribe starts after it. */
  seq: number;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  commands: SlashCommandInfo[] | null;
  /** The items came from the copy of a machine that is away, so nothing streams into them. */
  fromCopy?: boolean;
}

/**
 * An issue or a pull request on screen (#108), over the thread or the list
 * it was opened from. The daemon of `machine` reads it with `gh` in the
 * project's checkout, and every act goes back to that daemon.
 */
export interface ItemView {
  machine: string;
  projectId: string;
  number: number;
  item: GitHubItem | null;
  loading: boolean;
  error: string | null;
  /** An act is in flight, so the buttons wait. */
  busy: boolean;
  /** The text in the comment box, kept across paints. */
  draft: string;
}

export interface State {
  machines: Map<string, MachineSlot>;
  /** Project groups the reader folded shut, by group key. */
  folded: Set<string>;
  /** The thread on screen, or null for the list. */
  view: View | null;
  /** The issue or the pull request on screen, over the thread or the list. */
  item: ItemView | null;
  /** Draft text per `machine:thread`, kept while the reader browses. */
  drafts: Map<string, string>;
  /**
   * The files waiting to go with a draft, per `machine:thread` (#135).
   *
   * Each carries the tag that stands for it in the draft, and the tag is the
   * only record: delete the word and the file does not go. The same rule the
   * TUI keeps, in the same code — `@covey/client` holds it.
   */
  attachments: Map<string, TaggedAttachment[]>;
  /**
   * What the composer says while it is busy with files: reading them, or
   * sending them. A phone on a mobile link takes seconds over 4 MB, and a
   * composer that looks idle meanwhile is a composer the reader taps again.
   */
  attaching: string | null;
  /**
   * The messages the reader sent that the daemon has not put in the
   * transcript yet, per thread. A send empties the composer at once and puts
   * the message here; the transcript paints it, marked, until the daemon's
   * own item takes its place (`Outbox` in `@covey/client`).
   */
  outbox: Outbox;
  /**
   * Why the composer refused a send before anything went, per
   * `machine:thread`: for example a file that still uploads. The draft stays.
   */
  refused: Map<string, string>;
  /**
   * Goes up by one each time covey itself rewrites a draft: a send empties
   * it, and an edit puts a failed message back. A composer that holds its own
   * copy of the text reads the draft again when this moves.
   */
  draftRev: number;
  /** The token and the other addresses of the primary daemon, once asked for. */
  access: MachineAccess | null;
  /** The settings panel is open over the list. */
  showAddresses: boolean;
  /** A project group the reader is picking a machine for, to start a thread. */
  choosing: string | null;
  /** The settings sheet over the page, or null when none is open. */
  sheet: SheetState | null;
  /**
   * The picture open full size over the page (#110), or null when none is.
   *
   * Held here rather than in the renderer's own DOM, because the back control
   * has to know it is there: `/media` on the route says a picture is open, and
   * this says which (#167). The pair is what lets a reload of a `/media` route
   * tell "the reader opened a picture" from "somebody pasted this URL".
   */
  media: { src: string; alt: string } | null;
  /**
   * How much of a transcript is painted before the reader taps a row (#149).
   *
   * A preference of this device, kept in `localStorage` by `main.ts` — the
   * phone reads a thread at `compact` while the laptop that runs it reads the
   * same thread at `full`. It travels in no command and no event.
   */
  lod: Lod;
  /**
   * Paint the threads covey hides from the reader (`Thread.hidden`): its
   * automated reviewers. A preference of the device, like `lod`, kept in
   * `localStorage` and carried in no command.
   */
  showHidden: boolean;
  /**
   * Transcript rows the reader changed from what `lod` gives them.
   *
   * A *toggle*, not a list of open rows: at `full` every call starts open, so
   * a key in here shuts one. Per session, and dropped when the level changes —
   * a tap was an answer to the level it was made at.
   */
  toggledRows: Set<string>;
  /**
   * The window is at least `layout.wideFrom` wide, so the page shows the list
   * and the open thread side by side (#342). `main.ts` sets it from `matchMedia`.
   */
  wide: boolean;
  /**
   * How this device lays the page out: where the two panes start, how wide the
   * sidebar is, and whether the reader hid it. A preference of the device, like
   * `lod`: kept in `localStorage` and carried in no command.
   */
  layout: LayoutPrefs;
}

export function emptyState(): State {
  return { machines: new Map(), folded: new Set(), view: null, item: null, drafts: new Map(), attachments: new Map(), attaching: null, outbox: new Outbox(), refused: new Map(), draftRev: 0, access: null, showAddresses: false, choosing: null, sheet: null, media: null, lod: DEFAULT_LOD, showHidden: false, toggledRows: new Set(), wide: false, layout: { ...DEFAULT_LAYOUT } };
}

export function addMachine(s: State, key: string, name: string, primary = false, token?: string): MachineSlot {
  const slot: MachineSlot = { key, name, conn: "connecting", connError: null, info: null, projects: new Map(), threads: new Map(), primary, update: null, appBuild: null, token };
  s.machines.set(key, slot);
  return slot;
}

/**
 * What each machine said about panels, for `panelBoxes` (#249). A machine that
 * is not connected is away; its last answer stays, and `panelBoxes` says where
 * the panel runs rather than painting an empty box.
 */
export function panelsOf(s: State): MachinePanels[] {
  return [...s.machines.values()].map((m) => ({
    machineId: m.info?.machineId ?? m.key, name: m.info?.name ?? m.name, fleet: m.info?.settings?.fleet ?? m.fleet ?? null,
    away: m.conn !== "connected", panels: m.panels ?? [],
  }));
}

export function primaryMachine(s: State): MachineSlot | undefined {
  for (const m of s.machines.values()) if (m.primary) return m;
  return undefined;
}

export function applyShellSnapshot(m: MachineSlot, snap: ShellSnapshot): void {
  tellMachine(m, snap.machine);
  m.projects = new Map(snap.projects.map((p) => [p.id, p]));
  m.threads = new Map(snap.threads.map((t) => [t.id, t]));
}

/**
 * What a machine says about itself, folded into its slot.
 *
 * The fleet is cached here rather than read where it is needed, because this
 * is the one moment a machine is in front of the client: a machine that is
 * away reports nothing, and dropping it into the default fleet meanwhile is
 * the one answer that moves a reader's work from one list to another.
 */
function tellMachine(m: MachineSlot, info: MachineInfo): void {
  m.info = info;
  m.name = info.name;
  m.fleet = cleanFleet(info.settings.fleet) ?? undefined;
}

export function applyShellEvent(s: State, m: MachineSlot, ev: ShellEvent): void {
  switch (ev.kind) {
    case "machine.updated": tellMachine(m, ev.machine); break;
    case "project.upserted": m.projects.set(ev.project.id, ev.project); break;
    case "project.removed": m.projects.delete(ev.projectId); break;
    case "thread.upserted":
      m.threads.set(ev.thread.id, ev.thread);
      if (s.view?.machine === m.key && s.view.threadId === ev.thread.id) s.view.thread = ev.thread;
      break;
    case "thread.removed":
      m.threads.delete(ev.threadId);
      break;
    // Runs are not on the phone yet. Their members are threads, and those
    // arrive on their own.
    case "run.upserted": case "run.removed": break;
  }
}

export function openView(s: State, machine: string, threadId: string): View {
  const v: View = { machine, threadId, thread: s.machines.get(machine)?.threads.get(threadId) ?? null, items: new Map(), seq: 0, hasMore: false, loading: true, error: null, commands: null };
  s.view = v;
  return v;
}

export function applyThreadSnapshot(v: View, snap: ThreadSnapshot): void {
  v.thread = snap.thread;
  v.items = new Map(snap.items.map((i) => [i.id, i]));
  v.seq = snap.seq;
  v.hasMore = snap.hasMore;
  v.commands = snap.commands;
  v.loading = false;
  v.error = null;
}

/** Fold one event into the open view. An event for another thread, or another machine, is dropped. */
export function applyThreadEvent(s: State, machine: string, threadId: string, ev: ThreadEvent): boolean {
  const v = s.view;
  if (!v || v.machine !== machine || v.threadId !== threadId) return false;
  switch (ev.kind) {
    case "item.upserted": v.items.set(ev.item.id, ev.item); s.outbox.settle(machine, threadId, (id) => v.items.has(id)); break;
    case "item.removed": v.items.delete(ev.itemId); break;
    case "thread.updated": v.thread = ev.thread; s.machines.get(machine)?.threads.set(ev.thread.id, ev.thread); break;
    // `/clear` (#16): the whole transcript at once, and there is no older page
    // behind an empty one.
    case "thread.cleared": v.items.clear(); v.hasMore = false; s.outbox.cleared(machine, threadId); break;
    case "commands.updated": v.commands = ev.commands; break;
  }
  // A resent snapshot carries each item's own seq, older than the
  // subscription's. Take the highest and never go backwards.
  v.seq = Math.max(v.seq, ev.seq);
  return true;
}

/** The items of a view in the order they happened. */
export function orderedItems(v: View): TimelineItem[] {
  return [...v.items.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The tones a thread's row can take. `timer` is a *painting* and not a state:
 * it is the dimmed row of a thread covey will come back to on its own, which
 * is a thread asleep on a timer it set and a thread held on the plan's usage
 * limit both. Neither is the reader's to act on, and both read wrong as
 * `idle`.
 */
export type Tone = "busy" | "waiting" | "error" | "done" | "timer" | "idle";

/** One word for the dot beside a thread. `waiting` wins, because it is the
 *  one the reader can do something about.
 *
 *  `done` asks `threadIsFinished` and not the turn alone: a thread whose turn
 *  ended into an automated review is not the reader's again yet, and the green
 *  dot said it was while the line beside it said "under review". */
export function threadTone(t: Thread): Tone {
  if (threadShownStatus(t) === "waiting") return "waiting";
  // Before the error, which is the state the row is in: a turn that stopped
  // on the plan's usage limit is work covey is holding, not work that failed,
  // and a red row would send the reader to a thread with nothing to do in it.
  if (threadOnLimit(t)) return "timer";
  if (t.status === "error" || t.latestTurn?.state === "error") return "error";
  if (threadIsBusy(t)) return "busy";
  if (threadIsFinished(t)) return "done";
  // A thread asleep on a timer it set. Its own tone and not `idle`,
  // because the row is dimmed from it: the reader has nothing to read there
  // until covey wakes it.
  if (threadOnTimer(t)) return "timer";
  return "idle";
}

/**
 * The fleet one machine is in: what it says, else what it last said, else the
 * default fleet.
 *
 * The machine declares its own fleet, so the terminal, the page and the app
 * all group it the same way and no client can put one machine in two fleets.
 * The rules themselves are `@covey/client`'s `fleets.ts`; this is only the
 * shape the page and the app keep their machines in.
 */
export function machineFleet(m: MachineSlot): string {
  return fleetOf(m.info?.settings.fleet, m.fleet);
}

/**
 * Every fleet this client can see, the default one first and the rest by name.
 *
 * A fleet with no machine in it is not here: nothing would be under it and
 * nothing to press. That is why the default fleet is not forced into the list
 * the way the TUI's own `fleetsOf` forces it — the TUI can move a machine
 * between fleets and so needs a row to move it back to, and neither the page
 * nor the app can.
 */
export function fleetsOf(s: State): string[] {
  return sortFleets([...s.machines.values()].map(machineFleet));
}

/**
 * One fleet as the list screen shows it.
 *
 * A fleet is the line between two sets of machines on one tailnet — the ones
 * at work and the ones at home — and the line is real: a project pools inside
 * one fleet and never across two. So when there is more than one, the app
 * opens on these rows and a tap goes into that fleet's projects, the way the
 * TUI's sidebar grows a level of fold above the projects.
 *
 * The counts are the whole reason a reader can stay on this screen: a fleet
 * must not hide that something inside it is working or waits on a person, the
 * rule the fleet row and the project row already keep in the terminal.
 */
export interface FleetRow {
  /** The name as its machines spell it, which is also the screen's title. */
  name: string;
  /** The name case folded: the row's identity, because `Work` and `work` are one fleet. */
  key: string;
  machines: number;
  projects: number;
  threads: number;
  /** How many of its threads are at work, and how many wait on the reader. */
  active: number;
  waiting: number;
}

export function fleetRows(s: State): FleetRow[] {
  // Every fleet with a machine in it, in the order `fleetsOf` gives, and the
  // projects walked **once** rather than once per fleet: this runs on every
  // frame of every turn, and a list of fleets is a row of counts that a
  // second walk would pay for twice.
  const rows = new Map<string, FleetRow>();
  for (const name of fleetsOf(s)) rows.set(fleetKey(name), { name, key: fleetKey(name), machines: 0, projects: 0, threads: 0, active: 0, waiting: 0 });
  for (const m of s.machines.values()) rows.get(fleetKey(machineFleet(m)))!.machines += 1;
  for (const p of projectRows(s)) {
    const row = rows.get(fleetKey(p.fleet))!;
    row.projects += 1;
    row.threads += p.threads.length;
    row.active += p.active;
    row.waiting += p.waiting;
  }
  return [...rows.values()];
}

/** A project on one machine. */
export interface ProjectHome {
  machine: string;
  machineName: string;
  conn: ConnState;
  project: Project;
}

export interface ThreadRef {
  machine: string;
  machineName: string;
  thread: Thread;
}

/**
 * One row of the list: a repository on one base branch, wherever it is checked
 * out. Two machines that hold the same repository on the same base are one
 * row, the way the TUI's sidebar shows one project with a pool of machines. A
 * project with no remote is its own row, keyed by its machine and id, because
 * nothing says it is the same as any other.
 *
 * Two projects of one repository that work from different branches are two
 * rows. They hold different work, and the reader must see which base the
 * threads in front of them start from.
 */
export interface ProjectRow {
  key: string;
  title: string;
  /** The branch its threads start from, or null for the remote's default. */
  base: string | null;
  /** The fleet every machine of this row is in. */
  fleet: string;
  homes: ProjectHome[];
  threads: ThreadRef[];
  /** How many of its threads are at work or wait on the reader. */
  active: number;
  waiting: number;
}

/**
 * The key of a project's row, and the key its fold is remembered under while
 * the client runs.
 *
 * A fleet other than the default scopes it (`fleetScope`), so one repository
 * cloned at work and at home is two rows with two folds. The scope of the
 * default fleet is empty, which is agreement with the TUI's own key and not a
 * fold that survives a launch: neither of this function's callers persists
 * `folded`, because `emptyState` builds a fresh set every time. The TUI is
 * where that matters, and its rule is the one to match.
 */
export function projectKey(machine: string, p: Project, fleet: string): string {
  const pool = projectPool(p);
  return fleetScope(fleet) + (pool ? `repo:${pool}` : `local:${machine}:${p.id}`);
}

/**
 * The list screen: every project with its live threads, newest first, pinned
 * ones at the top. Archived threads and tombstones of moved ones stay out —
 * the phone is for what is going on, not for the record. A thread whose
 * project the machine does not list is kept under a row of its own, so
 * nothing the daemon sent is silently dropped.
 *
 * `fleet` names one fleet, and is how the app's list screen shows a fleet on
 * its own. With none, every fleet's rows come back in one list, which is what
 * the page asks for — it has no fleet screen, and the fleet is a line on the
 * row instead.
 *
 * **A fleet is a real line and not a heading.** Two machines pool a repository
 * only when they are in one fleet, exactly as `projectGroups` has it in the
 * TUI: the same repository cloned at work and at home is two rows with their
 * own threads and their own machines, because work must never land on the
 * machine in the living room.
 */
export function projectRows(s: State, fleet?: string): ProjectRow[] {
  const rows = new Map<string, ProjectRow>();
  const row = (key: string, title: string, inFleet: string, base: string | null = null) => {
    let r = rows.get(key);
    if (!r) { r = { key, title, base, fleet: inFleet, homes: [], threads: [], active: 0, waiting: 0 }; rows.set(key, r); }
    return r;
  };
  for (const m of s.machines.values()) {
    const f = machineFleet(m);
    if (fleet !== undefined && fleetKey(f) !== fleetKey(fleet)) continue;
    for (const p of m.projects.values()) {
      // The covey chat's project is no project of the reader's: the title is
      // its way in, and a row for it here would be the chat twice (#247).
      if (isChatProject(p)) continue;
      // A project the reader put away is not a row here. The page has no
      // archived section and no way to add or remove a project — both are the
      // TUI's — so what it owes a reader is the list the TUI shows them, and
      // not a row they already took off that list.
      if (p.archivedAt) continue;
      const r = row(projectKey(m.key, p, f), p.title, f, p.baseBranch ?? null);
      r.homes.push({ machine: m.key, machineName: m.name, conn: m.conn, project: p });
    }
    for (const t of m.threads.values()) {
      // Hidden is hiding from the whole row, counts included: a number that
      // included a thread nobody can see is the confusion the hiding removes.
      // `threadIsHidden` lets one through when it needs a person, so a reviewer
      // waiting on an approval is never invisible.
      if (t.archivedAt || t.movedTo || threadIsHidden(t, s.showHidden)) continue;
      const p = m.projects.get(t.projectId);
      // The threads of an archived project go with it, or the row would come
      // back with no machine under it and no way to make a thread in it. The
      // chat's thread goes with its project, for the same reason.
      if (p?.archivedAt || isChatProject(p)) continue;
      const r = p ? row(projectKey(m.key, p, f), p.title, f, p.baseBranch ?? null) : row(`orphan:${m.key}:${t.projectId}`, "(project not listed)", f);
      r.threads.push({ machine: m.key, machineName: m.name, thread: t });
    }
  }
  // Two rows of one repository carry one title, so the base breaks the tie and
  // the order is the same on every paint. The row on the remote's default
  // branch sorts first.
  const out = [...rows.values()].sort((a, b) => a.title.localeCompare(b.title) || (a.base ?? "").localeCompare(b.base ?? ""));
  for (const r of out) {
    r.threads.sort((a, b) => byRecency(a.thread, b.thread));
    r.active = r.threads.filter((x) => threadIsBusy(x.thread)).length;
    r.waiting = r.threads.filter((x) => threadTone(x.thread) === "waiting").length;
  }
  return out;
}

/**
 * Which chat a tap names: the covey chat, a fleet's, or that of a project row.
 * A string, so the page can keep it on an element and look the rest up when
 * the reader taps, and never act on a row as it was at an older paint.
 */
export type ChatAt = "covey" | `fleet:${string}` | `project:${string}`;

/** `State.choosing` while the reader picks the machine a chat starts on. */
export function chatChoosing(at: ChatAt): string {
  return `chat:${at}`;
}

/** What the chat at `at` is about, or null when that row is gone or holds no project a machine lists. */
export function chatScope(s: State, at: ChatAt): ChatScope | null {
  if (at === "covey") return { level: "covey", fleet: chatFleet(s) };
  if (at.startsWith("fleet:")) return { level: "fleet", fleet: at.slice("fleet:".length) };
  const row = projectRows(s).find((r) => r.key === at.slice("project:".length));
  return row ? projectScope(row) : null;
}

/** What the chat of a project row is about, or null for a row whose project no machine lists. */
export function projectScope(row: ProjectRow): ChatScope | null {
  if (row.homes.length === 0) return null;
  return { level: "project", fleet: row.fleet, title: row.title, members: row.homes.map((h) => ({ key: h.machine, projectId: h.project.id })) };
}

/**
 * The fleet the covey chat is looked for first in (#247), and starts in: the
 * fleet of the machine that served the page, which is the machine the reader
 * chose to open, else the first one there is.
 */
export function chatFleet(s: State): string {
  const m = primaryMachine(s) ?? s.machines.values().next().value;
  return m ? machineFleet(m) : DEFAULT_FLEET;
}

/** The machines, as `chatTarget` in `@covey/client` reads them. */
export function chatMachines(s: State): ChatMachine[] {
  return [...s.machines.values()].map((m) => ({ key: m.key, connected: m.conn === "connected", fleet: machineFleet(m), projects: m.projects.values() }));
}

/**
 * The live thread of a chat and the machine that holds it, once a connected
 * machine does, or a machine that is away and that another one holds a copy
 * of; else null, and a tap asks a machine to make one.
 */
export function heldChat(s: State, scope: ChatScope): { machine: string; thread: Thread } | null {
  const target = chatTarget(chatMachines(s), scope);
  const at = target.kind === "open" || target.kind === "away" ? s.machines.get(target.key) : undefined;
  const m = target.kind === "away" && !at?.copy ? undefined : at;
  const p = m ? chatProjectOf(m.projects.values(), scope, m.key) : undefined;
  const thread = m && p ? chatThreadOf(m.threads.values(), p.id) : null;
  return m && thread ? { machine: m.key, thread } : null;
}

/** The covey chat's live thread, or null. */
export function chatThread(s: State): { machine: string; thread: Thread } | null {
  return heldChat(s, { level: "covey", fleet: chatFleet(s) });
}

/** The tone of a chat's dot, or null while the chat has nothing to say. */
export function chatTone(s: State, scope: ChatScope | null): Tone | null {
  const held = scope && heldChat(s, scope);
  const tone = held ? threadTone(held.thread) : "idle";
  return tone === "idle" || tone === "done" ? null : tone;
}

/** What a tap on a chat does next. The page and the phone both read this, so the two open one conversation. */
export type ChatStep =
  | { kind: "thread"; machine: string; threadId: string }
  /** Ask this machine for the chat. */
  | { kind: "ask"; machine: string; scope: ChatScope }
  | { kind: "choose" }
  | { kind: "error"; message: string };

/** `machine` is the reader's pick when there was a choice to make. */
export function chatStep(s: State, at: ChatAt, machine?: string): ChatStep {
  const scope = chatScope(s, at);
  if (!scope) return { kind: "error", message: "covey no longer lists that project" };
  const held = machine ? null : heldChat(s, scope);
  if (held) return { kind: "thread", machine: held.machine, threadId: held.thread.id };
  const target = machine ? { kind: "open" as const, key: machine } : chatTarget(chatMachines(s), scope);
  if (target.kind === "none") return { kind: "error", message: chatOfflineError(scope) };
  if (target.kind === "away") return { kind: "error", message: chatAwayError(s.machines.get(target.key)?.name ?? target.key, scope) };
  if (target.kind === "choose") return { kind: "choose" };
  return { kind: "ask", machine: target.key, scope };
}

/** What the reader picks a machine for: the words, and the machines in order. Null when there is nothing to pick. */
export function chatChoice(s: State, at: ChatAt): { title: string; keys: string[] } | null {
  const scope = s.choosing === chatChoosing(at) ? chatScope(s, at) : null;
  const target = scope ? chatTarget(chatMachines(s), scope) : null;
  return target?.kind === "choose" ? { title: `Start the ${chatName(scope!)} on`, keys: target.keys } : null;
}

/**
 * Every thread of every machine, for a reader that wants them all.
 *
 * `hiddenPanel` in `@covey/client` takes plain threads, because the TUI keeps
 * its machines in a shape of its own; this is the page's shape flattened.
 */
export function allThreads(s: State): Thread[] {
  return [...s.machines.values()].flatMap((m) => [...m.threads.values()]);
}

function byRecency(a: Thread, b: Thread): number {
  if (!!a.pinnedAt !== !!b.pinnedAt) return a.pinnedAt ? -1 : 1;
  return (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt);
}

/** The homes of a row a new thread can go to: connected machines only. */
export function openHomes(r: ProjectRow): ProjectHome[] {
  return r.homes.filter((h) => h.conn === "connected");
}

/** What an empty list of projects says, and why it is empty. */
export interface EmptyNote {
  title: string;
  hint?: string;
}

/**
 * What to say when there is no project to paint.
 *
 * **Never "no projects" about a machine that did not answer.** A machine
 * asleep must not read as a project with nothing in it — the rule `covey
 * threads` keeps for a fleet member it could not reach, and #132's rule that
 * one word must not stand for four different problems. It matters most on the
 * app's fleet screen: the banner over the list speaks for the *primary*
 * machine alone, which inside a fleet is very often not one of the machines
 * that fleet is made of, so this sentence is all the reader gets.
 *
 * `fleet` scopes it to one fleet, as `projectRows` is scoped. The machines
 * decide, not the rows: a fleet whose one machine is away has nothing to show
 * and something to say.
 */
export function emptyProjects(s: State, fleet?: string): EmptyNote {
  const scope = [...s.machines.values()].filter((m) => fleet === undefined || fleetKey(machineFleet(m)) === fleetKey(fleet));
  if (scope.length === 0) return { title: "No machines here yet.", hint: "Add the machine that runs covey." };
  const away = scope.filter((m) => m.conn !== "connected");
  if (away.length === scope.length) {
    // Nothing is connected, so there is nothing this list could show. A
    // machine still dialling is told apart from one that gave up: the first
    // is a wait and the second is a sentence about a machine that is off.
    const names = away.map((m) => m.name).join(", ");
    if (away.some((m) => m.conn === "connecting")) return { title: scope.length === 1 ? "Waiting for the machine…" : "Waiting for the machines…" };
    return {
      title: away.length === 1 ? `${names} is not answering.` : `${names} are not answering.`,
      hint: away.length === 1 ? "Its projects are here when it does." : "Their projects are here when they do.",
    };
  }
  if (away.length > 0) {
    const names = away.map((m) => m.name).join(", ");
    return { title: "No projects yet.", hint: `${names} ${away.length === 1 ? "is" : "are"} not answering, so anything there is not in this list.` };
  }
  return { title: "No projects yet.", hint: "Start one in the TUI, and it appears here." };
}

/**
 * What the banner says. Only the primary daemon speaks here: it is the
 * page's own connection, and without it there is nothing on screen to trust.
 * A fleet machine that is down is a line on the settings page, not a banner
 * over the list — a machine that is off for the day would otherwise sit
 * over every visit.
 */
export function connectionSummary(s: State): { state: ConnState; text: string } {
  const p = primaryMachine(s);
  if (!p) return { state: "connecting", text: "connecting…" };
  if (p.conn === "connected") return { state: "connected", text: "" };
  const why = p.connError ? ` · ${p.connError}` : "";
  return { state: p.conn, text: p.conn === "offline" ? `offline${why} · tap to retry` : p.conn === "error" ? `error${why}` : "connecting…" };
}

/**
 * The link for one address. The browser keeps the token per address, so a
 * link to another address carries it; the page there stores it and drops it
 * from the URL. A tailnet address needs none: `whois` vouches for the phone.
 */
export function addressLink(a: WebAddress, token: string): string {
  return a.kind === "tailnet" ? a.url : `${a.url}?token=${token}`;
}

/** True when `url` is the address this page was opened at. */
export function isCurrentAddress(url: string, origin: string): boolean {
  return url.replace(/\/$/, "").toLowerCase() === origin.replace(/\/$/, "").toLowerCase();
}

/** One line for an update's progress: the step that runs, or how it ended. */
export function updateLabel(u: MachineUpdate | null): string {
  if (!u) return "";
  if (u.state === "failed") return `update failed: ${u.error ?? "see the daemon log"}`;
  if (u.state === "succeeded") return `updated${u.toCommit ? ` to ${u.toCommit}` : ""}`;
  if (u.state === "restarting") return "restarting…";
  const step = u.steps.find((s) => s.status === "running");
  return step ? `${step.label}…` : `update: ${u.state}`;
}

/**
 * One line for an app build's progress: the step that runs, or how it ended.
 *
 * `updateLabel`'s sibling, and it says the version at the end because that is
 * the whole question the reader has — a build that succeeded and left the same
 * version is one they need not install.
 */
export function appBuildLabel(r: AppBuildRun | null): string {
  if (!r) return "";
  if (r.state === "failed") return `the build failed: ${r.error ?? "see the daemon log"}`;
  if (r.state === "succeeded") return `built covey ${r.built?.version ?? "the app"}`;
  const step = r.steps.find((s) => s.status === "running");
  // The steps are named for what they run, and gradle is the long one: a
  // reader who sees `apk…` for forty minutes has to be told that is the job.
  switch (step?.name) {
    case "install": return "installing the app's dependencies…";
    case "prebuild": return "writing the native project…";
    case "apk": return "compiling the app — this takes tens of minutes…";
    default: return "building…";
  }
}

/** The words for a bind mode, the same ones the TUI's panel uses. */
export function bindLabel(bind: string | undefined): string {
  switch (bind) {
    case "tailnet": return "tailnet only";
    case "all": return "tailnet and LAN";
    case "loopback": return "this machine only";
    case undefined: return "unknown";
    default: return bind;
  }
}

/** `now`, `5m`, `3h`, `2d`: the same words the TUI's sidebar uses. */
export function relTime(iso: string | null, now = Date.now()): string {
  if (!iso) return "";
  const d = now - Date.parse(iso);
  if (d < 60_000) return "now";
  if (d < 3_600_000) return `${Math.floor(d / 60000)}m`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h`;
  return `${Math.floor(d / 86_400_000)}d`;
}

/** What the header says about a thread: the turn, then the session. */
export function threadStatusLabel(t: Thread): string {
  if (t.pendingApprovals > 0) return "needs approval";
  // A request that the supervisor holds is not the reader's (#54).
  if (threadAwaitsSupervisor(t)) return "asked the thread that spawned it";
  if (t.status === "waiting") return "waiting for you";
  if (t.latestTurn?.state === "running") {
    // A turn no message asked for: a background task woke the agent (#156).
    // Say which it is, or a thread the reader never wrote to reads as one that
    // answered somebody else.
    const word = t.latestTurn.unprompted ? "background work" : "working";
    return t.queuedTurns > 0 ? `${word} · ${t.queuedTurns} queued` : word;
  }
  if (t.status === "starting") return "starting";
  // The usage limit comes before the error for `threadTone`'s reason, and
  // says which limit and when covey tries again: `limitLine` is the sentence
  // every client says, in `@covey/client`.
  if (threadOnLimit(t)) return limitLine(t.usageLimit!, Date.now());
  if (t.status === "error" || t.latestTurn?.state === "error") return t.lastError ? `error: ${t.lastError}` : "error";
  if (t.latestTurn?.state === "interrupted") return "interrupted";
  // A thread with a pull request open sits still while covey's own reviewers
  // read the change, and "idle" is what made that read as stalled. The
  // reviewers are hidden, so this line is the one place the reader sees the
  // loop running. It comes after every state that needs a person: being
  // reviewed is not something the reader has to act on.
  const reviewing = threadReviewing(t);
  if (reviewing > 0) return reviewing === 1 ? "under review" : `under review · ${reviewing} reviewers`;
  // A thread asleep on a timer. After the review, for the review's own
  // reason: neither is something the reader has to act on, and `idle` about a
  // thread covey will wake in seven minutes is the word that reads as stalled.
  // `timerLine` is the sentence every client says, in `@covey/client`.
  if (threadOnTimer(t)) return timerLine(t.timer!, Date.now());
  return "idle";
}

// ---------------------------------------------------------------------------
// The URL
// ---------------------------------------------------------------------------

/**
 * What the hash names: a thread, `#/t/<machine>/<thread>`; an issue or a pull
 * request, `#/gh/<machine>/<project>/<number>`; or the list, no hash. The
 * browser's back control, a swipe from the edge and a reload all read it.
 *
 * A picture open full size is a *layer* over one of those, and it is in the
 * hash too, as a `/media` suffix (#167). That is what makes the back control
 * shut the picture instead of leaving it on the screen and navigating out of
 * the conversation underneath it.
 *
 * The suffix says *that* a picture is open and never *which*. The source of an
 * inline picture is the daemon's `/file` route carrying that machine's token,
 * and `readToken` in `main.ts` takes the token out of the address bar on the
 * first load on purpose; naming the picture here would write it back into the
 * browser's history. So a reload of a `/media` route lands on the screen the
 * picture was over, and `applyRoute` puts the URL back to match.
 */
export type Screen =
  | { kind: "thread"; machine: string; threadId: string }
  | { kind: "item"; machine: string; projectId: string; number: number };

/**
 * A screen, and whether a picture is open over it.
 *
 * Written as an intersection so the layer is stated once. `(A | B) & C` is
 * `(A & C) | (B & C)`, so `r.kind` still narrows to the one screen's fields.
 */
export type Route = (Screen & { media: boolean }) | null;

/** The suffix that says a picture is open over the route before it. */
const MEDIA = "/media";

function screenOf(hash: string): Screen | null {
  const t = /^#\/t\/([^/]+)\/([^/]+)$/.exec(hash);
  if (t) return { kind: "thread", machine: decodeURIComponent(t[1]!), threadId: decodeURIComponent(t[2]!) };
  const i = /^#\/gh\/([^/]+)\/([^/]+)\/(\d+)$/.exec(hash);
  if (i) return { kind: "item", machine: decodeURIComponent(i[1]!), projectId: decodeURIComponent(i[2]!), number: Number(i[3]) };
  return null;
}

export function routeOf(hash: string): Route {
  // The whole hash first, and the suffix taken off only when that fails. A
  // conversation whose id is `media` ends its own hash in the layer's name, and
  // read the other way round it would come out as a layer over nothing — which
  // is the list, so the reader's thread would vanish on a reload. A screen
  // never has a spare segment, so the two can never both parse.
  const plain = screenOf(hash);
  if (plain) return { ...plain, media: false };
  if (!hash.endsWith(MEDIA)) return null;
  const under = screenOf(hash.slice(0, -MEDIA.length));
  // A bare `#/media` is over nothing. There is no screen to shut it back to,
  // so it reads as the list rather than as a layer.
  return under ? { ...under, media: true } : null;
}

export function threadHash(machine: string, threadId: string): string {
  return `#/t/${encodeURIComponent(machine)}/${encodeURIComponent(threadId)}`;
}

export function itemHash(machine: string, projectId: string, number: number): string {
  return `#/gh/${encodeURIComponent(machine)}/${encodeURIComponent(projectId)}/${number}`;
}

/** The hash of one route, with no layer on it: the screen a picture is over. */
export function baseHash(r: Route): string {
  if (!r) return "";
  return r.kind === "thread" ? threadHash(r.machine, r.threadId) : itemHash(r.machine, r.projectId, r.number);
}

/** The same hash with a picture open over it. */
export function mediaHash(base: string): string {
  return base ? base + MEDIA : "";
}

// ---------------------------------------------------------------------------
// An issue or a pull request (#108)
// ---------------------------------------------------------------------------

/**
 * The forms a project's conversation reads: `#N` and `!N` from the links of
 * its forge (#282), then the reference forms of the approved extensions of
 * its machine that reach it (#277). A forge that gives no link gives no form,
 * so `#N` in a project of the local forge stays text.
 */
export function projectForms(s: State, machine: string, projectId: string | undefined): LinkForm[] {
  const m = s.machines.get(machine);
  if (!m) return [];
  const p = projectId ? m.projects.get(projectId) : undefined;
  return [...forgeForms(p?.links), ...referenceForms(m.info?.extensions, { fleet: machineFleet(m), pool: p ? projectPool(p) : null })];
}

/** The forms the open thread reads: `projectForms` of its project. */
export function viewReferences(s: State, v: View): LinkForm[] {
  return projectForms(s, v.machine, v.thread?.projectId);
}

/** The actions the open thread's replies may offer (#277): the approved extensions of its machine that reach its project. */
export function viewActions(s: State, v: View): Map<string, LiveAction> {
  const m = s.machines.get(v.machine);
  if (!m) return new Map();
  const p = v.thread ? m.projects.get(v.thread.projectId) : undefined;
  return liveActions(m.info?.extensions, { fleet: machineFleet(m), pool: p ? projectPool(p) : null });
}

/**
 * The `#N` and `!N` of the forge in one piece of plain text (#282), as
 * offsets, so a renderer can split it. Only the forge's own forms are read:
 * plain text is the reader's message and covey's notes.
 */
export function findRefs(text: string, forms: readonly LinkForm[]): ReferenceHit[] {
  return findReferences(text, forms.filter((f) => f.forge));
}

/**
 * The issue a thread took and the pull request it opened. `label` is the chip
 * on the row, short enough to sit in one line of text. `menuLabel` is the row
 * of the sheet (#115), where there is room to say what it is.
 */
export function threadRefs(t: Thread): ItemRef[] {
  const out: ItemRef[] = [];
  if (t.issue) out.push({ kind: "issue", number: t.issue.number, label: `#${t.issue.number}`, menuLabel: `View issue #${t.issue.number}` });
  const pull = t.pullRequest?.number ?? t.watch?.number;
  if (pull) out.push({ kind: "pull", number: pull, label: `PR #${pull}`, menuLabel: `View pull request #${pull}` });
  return out;
}

/** One reference a thread holds, as `threadRefs` reports it. */
export interface ItemRef { kind: "issue" | "pull"; number: number; label: string; menuLabel: string }

/** What the id of a sheet row that opens an item starts with; the number follows. */
export const VIEW_ROW = "view:";

/** The item a sheet row opens, or null when the row is a setting. */
export function viewRowNumber(id: string): number | null {
  if (!id.startsWith(VIEW_ROW)) return null;
  const n = Number(id.slice(VIEW_ROW.length));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** One word for the state of an item, as the chip on the item screen says it. */
export function itemStateLabel(item: GitHubItem): "open" | "closed" | "merged" | "draft" {
  if (item.kind === "pull") {
    if (item.state === "MERGED") return "merged";
    if (item.state === "CLOSED") return "closed";
    return item.isDraft ? "draft" : "open";
  }
  return item.state === "CLOSED" ? "closed" : "open";
}

/** What the checks add up to: the worst state wins, and no checks is nothing to say. */
export function checksLabel(item: GitHubPullRequest): { state: "success" | "failure" | "pending" | "none"; text: string } {
  const c = item.checks;
  if (c.length === 0) return { state: "none", text: "no checks" };
  const failed = c.filter((x) => x.state === "failure").length;
  const pending = c.filter((x) => x.state === "pending").length;
  const passed = c.filter((x) => x.state === "success").length;
  if (failed) return { state: "failure", text: `${failed} of ${c.length} checks failed` };
  if (pending) return { state: "pending", text: `${pending} of ${c.length} checks running` };
  return { state: "success", text: passed === c.length ? `${c.length} checks passed` : `${passed} passed, ${c.length - passed} skipped` };
}

/** The acts the item screen offers, by kind and state. A merged pull request takes a comment and nothing else. */
export function itemActions(item: GitHubItem): { action: GitHubAction; label: string; tone: "primary" | "danger" | "" ; needsBody: boolean }[] {
  const comment = { action: { kind: "comment", body: "" } as GitHubAction, label: "Comment", tone: "" as const, needsBody: true };
  if (item.kind === "pull") {
    if (item.state === "MERGED") return [comment];
    if (item.state === "CLOSED") return [comment, { action: { kind: "reopen" }, label: "Reopen", tone: "", needsBody: false }];
    return [
      { action: { kind: "review", event: "approve" }, label: "Approve", tone: "primary", needsBody: false },
      { action: { kind: "review", event: "request_changes" }, label: "Request changes", tone: "danger", needsBody: true },
      comment,
      { action: { kind: "merge", method: "merge" }, label: "Merge", tone: "primary", needsBody: false },
      { action: { kind: "close" }, label: "Close", tone: "danger", needsBody: false },
    ];
  }
  if (item.state === "CLOSED") return [comment, { action: { kind: "reopen" }, label: "Reopen", tone: "", needsBody: false }];
  return [comment, { action: { kind: "close" }, label: "Close", tone: "danger", needsBody: false }];
}

/** The live thread on `machine` that took the issue or opened the pull request, if one did. */
export function holderOf(s: State, machine: string, projectId: string, number: number): Thread | null {
  const m = s.machines.get(machine);
  if (!m) return null;
  for (const t of m.threads.values()) {
    if (t.projectId !== projectId || t.archivedAt || t.movedTo) continue;
    if (t.issue?.number === number || t.pullRequest?.number === number || t.watch?.number === number) return t;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Media (#110)
// ---------------------------------------------------------------------------

/**
 * True when GitHub serves the URL only to the account: a user attachment, or
 * the image host GitHub rewrites one to. Those go through the daemon, which
 * holds the token; any other image loads as it is.
 */
export function isGitHubAttachment(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "https:") return false;
  if (u.hostname === "github.com") return u.pathname.startsWith("/user-attachments/assets/");
  return u.hostname === "private-user-images.githubusercontent.com" || u.hostname === "user-images.githubusercontent.com";
}

/**
 * Where the page loads a piece of media from: the daemon's media route for a
 * GitHub attachment, with the page's token when it has one, else the URL
 * itself. The route answers with the signed link GitHub gives the token.
 */
export function mediaSrc(url: string, token: string | undefined): string {
  if (!isGitHubAttachment(url)) return url;
  return `/media?url=${encodeURIComponent(url)}${token ? `&token=${encodeURIComponent(token)}` : ""}`;
}

/** What a bare URL on a line of its own is, by its extension, or by being a GitHub attachment, which is a video when it is not an image. */
export function mediaKind(url: string): "image" | "video" | null {
  const path = url.split(/[?#]/)[0]!.toLowerCase();
  if (/\.(png|jpe?g|gif|webp|svg|avif)$/.test(path)) return "image";
  if (/\.(mp4|mov|webm|m4v)$/.test(path)) return "video";
  // GitHub puts an image in `![]()` or `<img>`, and a video as a bare URL.
  if (isGitHubAttachment(url) && new URL(url).hostname === "github.com") return "video";
  return null;
}

// ---------------------------------------------------------------------------
// The files waiting on a draft (#135)
// ---------------------------------------------------------------------------

/** The key a draft and its files are held under. One thread on one machine. */
export function composerKey(machine: string, threadId: string): string {
  return `${machine}:${threadId}`;
}

/** The files waiting to go with a thread's draft. */
export function pendingAttachments(s: State, machine: string, threadId: string): TaggedAttachment[] {
  return s.attachments.get(composerKey(machine, threadId)) ?? [];
}

export function setPendingAttachments(s: State, machine: string, threadId: string, atts: TaggedAttachment[]): void {
  const key = composerKey(machine, threadId);
  if (atts.length === 0) s.attachments.delete(key);
  else s.attachments.set(key, atts);
}

/**
 * Drop the files whose tag the reader deleted from the draft. The tag is the
 * only record of a file in the text, so no tag means no attachment.
 */
export function syncAttachments(s: State, machine: string, threadId: string, text: string): TaggedAttachment[] {
  const cur = pendingAttachments(s, machine, threadId);
  if (cur.length === 0) return cur;
  const kept = keepTagged(text, cur);
  if (kept.length !== cur.length) setPendingAttachments(s, machine, threadId, kept);
  return kept;
}

/**
 * What of a pending list goes over the wire. The rule is `@covey/client`'s,
 * beside the fields it strips, because the TUI sends the same draft and cannot
 * import this package; the page and the phone reach it through here, which is
 * the one door `mobile/` has into the state.
 */
export { sendableAttachments } from "@covey/client";

/** The one line a composer shows about a send it refused, or null. */
export function outgoingLine(s: State, machine: string, threadId: string): string | null {
  return s.refused.get(composerKey(machine, threadId)) ?? null;
}

/**
 * How a client sends one local message: the command with the files it is
 * given. It throws "not connected" when there is no connection.
 */
export type SendGo = (m: LocalMessage, attachments: Attachment[]) => Promise<unknown>;

/**
 * Send a draft. The composer empties at once, and the message goes into the
 * transcript as a local message, marked while it goes. The daemon's own item
 * takes its place when it arrives. A failure leaves the message in the
 * transcript with a mark, and the text and the files stay in it, so the
 * reader can send it again (`retrySend`) or edit it (`editSend`). Whatever the
 * reader types meanwhile is a new draft, and nothing touches it.
 *
 * @returns null when the daemon has the message, or the reason it failed.
 */
export function sendDraft(s: State, machine: string, threadId: string, text: string, go: SendGo, schedule: () => void): Promise<string | null> {
  const key = composerKey(machine, threadId);
  // The draft as it stands, chips and all, so an edit gives back what the reader saw.
  const draft = s.drafts.get(key) ?? text;
  // The tag in the text is the file. Whatever lost its tag does not go.
  const attachments = syncAttachments(s, machine, threadId, text);
  const m = s.outbox.add({ machine, threadId, turnId: uuid(), draft, text, attachments });
  s.drafts.delete(key);
  setPendingAttachments(s, machine, threadId, []);
  s.refused.delete(key);
  s.draftRev++;
  schedule();
  return s.outbox.deliver(m, (x) => go(x, sendableAttachments(x.attachments)), schedule);
}

/** Send a failed or waiting message again, under a new turn id. */
export function retrySend(s: State, machine: string, threadId: string, turnId: string, go: SendGo, schedule: () => void): Promise<string | null> {
  const m = s.outbox.again(machine, threadId, turnId, uuid());
  if (!m) return Promise.resolve(null);
  schedule();
  return s.outbox.deliver(m, (x) => go(x, sendableAttachments(x.attachments)), schedule);
}

/**
 * Send every message of one machine that waited for its connection. A
 * message that waits never reached the daemon, so it cannot go twice.
 */
export function sendWaiting(s: State, machine: string, go: SendGo, schedule: () => void): void {
  for (const m of s.outbox.waiting(machine)) void retrySend(s, machine, m.threadId, m.turnId, go, schedule);
}

/**
 * Take a failed message out of the transcript and put it back in the
 * composer, text and files. A draft the reader started meanwhile stays after
 * it, under a blank line (`mergeDraft`).
 */
export function editSend(s: State, machine: string, threadId: string, turnId: string): boolean {
  const m = s.outbox.find(machine, threadId, turnId);
  if (!m || m.state === "sending" || m.state === "sent") return false;
  s.outbox.remove(machine, threadId, turnId);
  const key = composerKey(machine, threadId);
  s.drafts.set(key, mergeDraft(m.draft, s.drafts.get(key) ?? ""));
  const held = pendingAttachments(s, machine, threadId);
  const tags = new Set(held.map((a) => a.tag));
  setPendingAttachments(s, machine, threadId, [...m.attachments.filter((a) => !tags.has(a.tag)), ...held]);
  s.draftRev++;
  return true;
}

/**
 * Empty a composer that covey itself sent: a `/clear` the daemon took, or a
 * `!` command that started. The draft and its chips go, and `draftRev` moves,
 * so a composer that holds its own copy of the text reads it again.
 */
export function takeDraft(s: State, machine: string, threadId: string): void {
  s.drafts.delete(composerKey(machine, threadId));
  setPendingAttachments(s, machine, threadId, []);
  s.refused.delete(composerKey(machine, threadId));
  s.draftRev++;
}

/**
 * Say why a send did not go, and keep the draft: the composer refused it
 * before anything went over the wire, for example while a file uploads.
 */
export function refuseSend(s: State, machine: string, threadId: string, reason: string): void {
  s.refused.set(composerKey(machine, threadId), unsentLine(reason));
}

/**
 * The reader changed the draft. A refusal line goes when the draft is empty,
 * because then there is no message left for it to talk about.
 *
 * @returns true when the line went, so the caller paints.
 */
export function draftEdited(s: State, machine: string, threadId: string, text: string): boolean {
  const key = composerKey(machine, threadId);
  if (text.trim() || !s.refused.has(key)) return false;
  s.refused.delete(key);
  return true;
}

/** How many bytes a list of attachments would send, base64 counted back to bytes. */
export function pendingBytes(atts: Attachment[]): number {
  return atts.reduce((n, a) => n + Math.floor(((a.data ?? "").length * 3) / 4), 0);
}

/** A machine's `ws://` key as the `http://` origin its routes answer on. */
export function httpBase(key: string): string {
  return key.replace(/^ws/, "http");
}

/**
 * The same, carrying that machine's own token when the page dials with one.
 *
 * It is what every route of a machine other than the one that served the page
 * needs: an `<img>` and an upload both send no header, so the credential has
 * to be on the URL. The TUI's `httpBaseFor` is this function.
 */
export function machineHttpBase(m: MachineSlot | undefined): string {
  if (!m) return "";
  return `${httpBase(m.key)}${m.token ? `?token=${encodeURIComponent(m.token)}` : ""}`;
}

/**
 * Where the bytes of a file dropped on a thread are (#135).
 *
 * The daemon that holds the thread serves them, which need not be the daemon
 * that served the page, so the URL is absolute and carries that machine's own
 * token: an `<img>` sends no header.
 */
export function threadFileSrc(m: MachineSlot | undefined, threadId: string, path: string): string {
  if (!m) return "";
  const q = new URLSearchParams({ thread: threadId, path });
  if (m.token) q.set("token", m.token);
  return `${httpBase(m.key)}/file?${q.toString()}`;
}

/** What a dropped file is on the screen: a picture, a video, or a name to tap. */
export function attachmentKind(a: Attachment): "image" | "video" | "file" {
  if (a.dir) return "file";
  if (isImageMime(a.mimeType)) return "image";
  if (a.mimeType.startsWith("video/")) return "video";
  return "file";
}

/**
 * The attachments of a user message, one row each, with a dropped directory
 * folded back into the one thing the reader dropped.
 */
export function attachmentRows(atts: Attachment[]): { key: string; label: string; kind: "image" | "video" | "file"; att: Attachment }[] {
  const out: { key: string; label: string; kind: "image" | "video" | "file"; att: Attachment }[] = [];
  const dirs = new Map<string, number>();
  for (const a of atts) {
    if (a.dir) {
      dirs.set(a.dir, (dirs.get(a.dir) ?? 0) + 1);
      continue;
    }
    out.push({ key: a.path || a.name, label: a.name, kind: attachmentKind(a), att: a });
  }
  for (const [dir, n] of dirs) {
    out.push({ key: `dir:${dir}`, label: `${dir}/ (${n} file${n === 1 ? "" : "s"})`, kind: "file", att: { name: dir, path: "", mimeType: "" } });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The settings sheet (#117)
// ---------------------------------------------------------------------------
//
// The phone had no way to change a setting. A conversation ran on whatever
// model its machine gave it, and the machine's own defaults were a TUI-only
// panel. Both now open the same sheet: a list of settings, and one page of
// choices per setting. This file holds what the sheet says; `render.ts` paints
// it and `main.ts` turns a choice into a command.

/** What a sheet is about: one conversation, or one machine. */
export type SheetTarget =
  | { kind: "thread"; machine: string; threadId: string }
  | { kind: "machine"; machine: string };

export interface SheetState {
  target: SheetTarget;
  /** `""` is the list of settings. Anything else is the choices of that setting. */
  page: string;
}

/** One row of the list of settings. */
export interface SheetRow {
  id: string;
  label: string;
  /** What the setting is now, at the right of the row. */
  value?: string;
  /** The row opens a page of choices. Without it the row acts at once. */
  choices?: boolean;
  tone?: "danger";
}

/** The prefix of the decision model's rows on a machine sheet. */
export const DECISION_ROW = "dec:";

/** One row of a page of choices. */
export interface SheetChoice {
  id: string;
  label: string;
  hint?: string;
  /** The value in force, ticked. */
  current: boolean;
}

/**
 * The models a machine offers, as its Claude Code reports them. The built-in
 * list stands in for a daemon too old to send one, and for the moment before
 * that daemon's first read answers.
 */
export function machineModels(m: MachineSlot | null | undefined): ModelChoice[] {
  return m?.info?.models ?? KNOWN_MODELS;
}

/** The words for a permission mode, the same ones the TUI's panel uses. */
export function permissionModeLabel(mode: PermissionMode | null | undefined): string {
  switch (mode) {
    case "default": return "Manual";
    case "acceptEdits": return "Auto";
    case "bypassPermissions": return "Bypass";
    case "plan": return "Plan";
    default: return "From Claude settings";
  }
}

const MODE_ORDER: PermissionMode[] = ["default", "acceptEdits", "bypassPermissions", "plan"];

const MODE_HINT: Record<PermissionMode, string> = {
  default: "approve every tool",
  acceptEdits: "file edits go through, other tools ask",
  bypassPermissions: "never ask",
  plan: "plan first, change nothing",
};

/**
 * The models to choose from, the one in force ticked.
 *
 * The rows come from the machine, so a phone dialling two machines is offered
 * what each one can actually run. `inherited` says what the first row — no
 * model of its own — ends up being, which is how the reader tells one Opus
 * from the next.
 */
export function modelChoices(current: string | null | undefined, models: ModelChoice[], inherited?: string): SheetChoice[] {
  return [
    // A machine that has not said what its default resolves to leaves the row
    // saying only where the setting comes from — `defaultModelName` answers "" there.
    { id: "", label: "From Claude settings", hint: inherited || "the model the machine's Claude settings pick", current: !current },
    ...models.map((k) => ({ id: k.id, label: k.label, hint: k.description ?? k.id, current: modelIsCurrent(k, current) })),
  ];
}

/**
 * The permission modes to choose from. A machine may also have no opinion, and
 * then its threads take the mode from the user's own Claude settings; a thread
 * always runs in one mode, so its page offers no such row.
 */
export function modeChoices(current: PermissionMode | null | undefined, withDefault: boolean): SheetChoice[] {
  const modes = MODE_ORDER.map((m) => ({ id: m, label: permissionModeLabel(m), hint: MODE_HINT[m], current: m === current }));
  if (!withDefault) return modes;
  return [{ id: "", label: permissionModeLabel(null), hint: "permissions.defaultMode", current: !current }, ...modes];
}

/** An on/off setting as two rows, so it reads the same way as the rest. */
export function onOffChoices(on: boolean, onHint: string, offHint: string): SheetChoice[] {
  return [
    { id: "on", label: "On", hint: onHint, current: on },
    { id: "off", label: "Off", hint: offHint, current: !on },
  ];
}

/** The thread a sheet is about, or null when it is about a machine or the thread is gone. */
export function sheetThread(s: State, sheet: SheetState): Thread | null {
  if (sheet.target.kind !== "thread") return null;
  return s.machines.get(sheet.target.machine)?.threads.get(sheet.target.threadId) ?? null;
}

/** The machine a sheet is about, whichever kind it is. */
export function sheetMachine(s: State, sheet: SheetState): MachineSlot | undefined {
  return s.machines.get(sheet.target.machine);
}

const NO_SETTINGS: MachineSettings = { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null };

/**
 * What a thread with no model of its own ends up running there: the project's
 * default, else the machine's, else whatever Claude Code itself picks. It is
 * the hint under the first row of the model page, so "From Claude settings"
 * says which model that is rather than leaving the reader to guess.
 */
export function inheritedModel(s: State, sheet: SheetState): string | undefined {
  const m = sheetMachine(s, sheet);
  const t = sheetThread(s, sheet);
  const { model } = threadModel(null, t ? m?.projects.get(t.projectId) : null, m?.info?.settings);
  return model ? modelLabel(model, machineModels(m)) : defaultModelName(m?.info?.claudeDefaultModel, machineModels(m));
}

/** The settings of a sheet's machine, or empty ones while it is not connected. */
export function sheetSettings(s: State, sheet: SheetState): MachineSettings {
  return sheetMachine(s, sheet)?.info?.settings ?? NO_SETTINGS;
}

/** The settings of one conversation. */
export function threadSheetRows(t: Thread, models: ModelChoice[] = KNOWN_MODELS, inherited?: string): SheetRow[] {
  return [
    // The chips in the list are text, so the sheet is the way to the item (#115).
    ...threadRefs(t).map((r) => ({ id: `${VIEW_ROW}${r.number}`, label: r.menuLabel })),
    // A thread with no choice of its own runs its project's, its machine's or
    // Claude Code's model, and the row names that one rather than "default".
    { id: "model", label: "Model", value: t.model || !inherited ? modelLabel(t.model, models) : inherited, choices: true },
    { id: "mode", label: "Permission mode", value: permissionModeLabel(t.permissionMode), choices: true },
    { id: "streaming", label: "Streaming", value: t.streaming ? "On" : "Off", choices: true },
    { id: "rename", label: "Rename conversation" },
    { id: "archive", label: "Archive conversation", tone: "danger" },
  ];
}

/**
 * The defaults of one machine. Every new thread there inherits them; a thread
 * that already runs keeps what it has.
 *
 * The web server row is left off the machine that serves this page: to turn it
 * off there is to close the page, and a row that ends the session it is tapped
 * in is a trap, not a setting.
 */
export function machineSheetRows(m: MachineSlot): SheetRow[] {
  const g = m.info?.settings ?? NO_SETTINGS;
  const rows: SheetRow[] = [
    { id: "model", label: "Default model", value: modelLabel(g.defaultModel, machineModels(m)), choices: true },
    { id: "mode", label: "Default mode", value: permissionModeLabel(g.defaultPermissionMode), choices: true },
    { id: "streaming", label: "Default streaming", value: g.defaultStreaming ? "On" : "Off", choices: true },
  ];
  if (!m.primary) rows.push({ id: "web", label: "Web server", value: g.webEnabled ? "On" : "Off", choices: true });
  // On unless the machine says otherwise, so an absent setting reads as on.
  rows.push({ id: "copies", label: "Keep copies of the fleet's conversations", value: g.keepCopies === false ? "Off" : "On", choices: true });
  rows.push({ id: "archive", label: "Archive when merged", value: g.archiveOnMerge === false ? "Off" : "On", choices: true });
  // The memory this machine spends on live sessions. Not a default a new thread
  // inherits, which is why `sheetNote` says something else on these two pages.
  const budget = m.info?.sessionBudget;
  rows.push({ id: "live", label: "Live sessions", value: liveValueLabel(g.maxLiveSessions, budget), choices: true });
  rows.push({ id: "idle", label: "Release when idle", value: idleValueLabel(g.sessionIdleMinutes, budget), choices: true });
  // The decision model (#206): the rows and their words are the shared ones.
  for (const r of decisionRows(g.decisions, m.info?.decisionKeySet)) {
    rows.push({ id: `${DECISION_ROW}${r.id}`, label: `Decision model: ${r.label}`, value: r.value, ...(r.id === "provider" || r.id === "threshold" ? { choices: true } : {}) });
  }
  return rows;
}

/** A shared session-limit choice as a sheet choice. */
function budgetSheetChoices(choices: BudgetChoice[]): SheetChoice[] {
  return choices.map((c) => ({ id: c.id, label: c.label, ...(c.hint ? { hint: c.hint } : {}), current: c.current }));
}

/** The rows of the list of settings, for whichever sheet is open. */
export function sheetRows(s: State, sheet: SheetState): SheetRow[] {
  if (sheet.target.kind === "thread") {
    const t = sheetThread(s, sheet);
    return t ? threadSheetRows(t, machineModels(sheetMachine(s, sheet)), inheritedModel(s, sheet)) : [];
  }
  const m = sheetMachine(s, sheet);
  return m ? machineSheetRows(m) : [];
}

/** The choices of the page a sheet is on. An unknown page has none. */
export function sheetChoices(s: State, sheet: SheetState): SheetChoice[] {
  if (sheet.target.kind === "thread") {
    const t = sheetThread(s, sheet);
    if (!t) return [];
    switch (sheet.page) {
      case "model": return modelChoices(t.model, machineModels(sheetMachine(s, sheet)), inheritedModel(s, sheet));
      case "mode": return modeChoices(t.permissionMode, false);
      case "streaming": return onOffChoices(t.streaming === true, "text arrives word by word", "each reply lands whole");
      default: return [];
    }
  }
  const m = sheetMachine(s, sheet);
  const g = sheetSettings(s, sheet);
  switch (sheet.page) {
    // Not `inheritedModel`: the row being unset here *is* the machine default,
    // so what it falls back to is Claude Code's own pick and nothing else.
    case "model": return modelChoices(g.defaultModel, machineModels(m), defaultModelName(m?.info?.claudeDefaultModel, machineModels(m)));
    case "mode": return modeChoices(g.defaultPermissionMode, true);
    case "streaming": return onOffChoices(g.defaultStreaming === true, "new threads show text as it arrives", "new threads show each reply whole");
    case "web": return onOffChoices(g.webEnabled === true, "this machine serves the phone client", "this machine serves nothing");
    case "copies": return onOffChoices(g.keepCopies !== false, "read and continue them here when their machine is away", "this machine copies no conversation");
    case "archive": return onOffChoices(g.archiveOnMerge !== false, "a merged pull request archives its thread", "the merge arrives as a turn, and the thread stays");
    case "live": return budgetSheetChoices(liveChoices(g.maxLiveSessions, m?.info?.sessionBudget));
    case "idle": return budgetSheetChoices(idleChoices(g.sessionIdleMinutes, m?.info?.sessionBudget));
    case `${DECISION_ROW}provider`: return DECISION_HOSTS.map((p) => ({ id: p.id, label: p.label, hint: p.hint, current: p.id === g.decisions?.provider }));
    case `${DECISION_ROW}threshold`: return thresholdChoices(g.decisions).map((c) => ({ id: c.id, label: c.label, ...(c.hint ? { hint: c.hint } : {}), current: c.current }));
    default: return [];
  }
}

/** What the head of the sheet says: the thing, then the setting being changed. */
export function sheetTitle(s: State, sheet: SheetState): string {
  const rows = sheetRows(s, sheet);
  const open = sheet.page ? rows.find((r) => r.id === sheet.page) : undefined;
  if (open) return open.label;
  if (sheet.target.kind === "thread") return sheetThread(s, sheet)?.title ?? "Conversation";
  return sheetMachine(s, sheet)?.name ?? "Machine";
}

/**
 * One line under the head, or `""` for none. A machine's sheet holds defaults,
 * and a default is not the setting a running thread has; the caption says so
 * where the reader is about to change one.
 */
export function sheetNote(s: State, sheet: SheetState): string {
  if (sheet.target.kind !== "machine") return "";
  const name = sheetMachine(s, sheet)?.name ?? "this machine";
  if (sheet.page === "web") return `Whether ${name} serves the phone client.`;
  // Neither session limit is a default a new thread inherits: both apply to
  // every thread on the machine, and to the ones running now.
  if (sheet.page === "live") return `How much memory ${name} may hold in live sessions. A session is about 250 MB.`;
  if (sheet.page === "idle") return `When ${name} stops the session of a thread nobody is using. The next message resumes it from the transcript.`;
  const base = `Every new thread on ${name} starts with this. A thread that runs keeps what it has.`;
  const behind = sheet.page === "" ? machineExtensionNotes(s, sheet.target.machine) : [];
  return behind.length ? `${base} Extensions: ${behind.join("; ")}.` : base;
}

/** What this machine's extensions say beside the rest of its fleet, as the terminal says it. */
export function machineExtensionNotes(s: State, key: string): string[] {
  const m = s.machines.get(key);
  if (!m) return [];
  const fleet = machineFleet(m);
  const same = [...s.machines.values()].filter((o) => o.info && machineFleet(o) === fleet);
  return extensionNotes(key, same.map((o) => ({ machine: o.key, id: o.info!.machineId, name: o.info!.name, away: o.conn !== "connected", extensions: o.info!.extensions ?? [] })));
}

/**
 * Everything on the open sheet, as one string. The renderer keeps the last one
 * and rebuilds only when it changes: a paint runs on every frame of a turn,
 * and a sheet rebuilt under a finger loses the tap.
 */
export function sheetKey(s: State, sheet: SheetState): string {
  const t = sheet.target;
  const head = [t.kind, t.machine, t.kind === "thread" ? t.threadId : "", sheet.page, sheetTitle(s, sheet), sheetNote(s, sheet)];
  const body = sheet.page
    ? sheetChoices(s, sheet).map((c) => `${c.id}:${c.current ? 1 : 0}`)
    : sheetRows(s, sheet).map((r) => `${r.id}:${r.value ?? ""}`);
  return [...head, ...body].join("|");
}

// ---- the transcript's rows (#149) ------------------------------------------

/**
 * Everything one transcript row paints, as one string.
 *
 * The renderer keeps the last one against the row's key and rebuilds only when
 * it changes. A paint runs on every frame of a turn, and a row rebuilt under a
 * finger loses the tap — the same rule `sheetKey` keeps for the settings sheet.
 *
 * A chain row is the reason this cannot be item identity: the row says how
 * many calls ran, how long they took and how many failed, so it changes when
 * any item under it does.
 */
export function rowSignature(row: TimelineRow): string {
  if (row.kind === "chain") {
    return ["c", row.label, row.open ? 1 : 0, row.items.length, row.running, row.failed, row.durationMs ?? ""].join("|");
  }
  if (row.kind === "said") return ["s", row.open ? 1 : 0, row.lead, row.items.map((i) => i.id).join(",")].join("|");
  return ["i", row.open ? 1 : 0, row.item.updatedAt, row.live ? 1 : 0].join("|");
}

/** The rows the open thread paints, at this device's level of detail. */
export function viewRows(s: State, v: View): TimelineRow[] {
  s.outbox.settle(v.machine, v.threadId, (id) => v.items.has(id));
  return timelineRows(withLocal(orderedItems(v), s.outbox.of(v.machine, v.threadId)), { lod: s.lod, toggled: s.toggledRows });
}

// ---- every picture in a conversation (#172) ---------------------------------

/** One piece of media in a transcript, in the order it arrived. */
export interface MediaRef {
  kind: "image" | "video";
  /** Where the bytes are: a URL in a reply, or a file in the thread's store. */
  source: { at: "url"; url: string } | { at: "file"; path: string };
  /** What to call it: an alt, a file name, or the URL's last segment. */
  label: string;
  /** The item it came from, so a tap can open the transcript at the right place. */
  itemId: string;
}

/** `![alt](url)`, a bare media URL on its own line, and GitHub's own `<img>`. */
const MEDIA_IN_TEXT = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)|<img\b[^>]*\bsrc="(https?:\/\/[^"]+)"[^>]*>|(?:^|\s)(https?:\/\/[^\s<>"']+)/g;

/**
 * Every picture and video in a transcript, oldest first.
 *
 * A screen too small for the transcript shows these as thumbs instead (#172),
 * and the web client's lightbox could walk the same list. It is pure and node
 * tested for the usual reason: two clients that disagree about what counts as a
 * picture show different numbers of them.
 *
 * Three places carry media, and all three are read: a reply's own markdown, the
 * files on a message the reader attached, and the files on a note the agent
 * wrote with `covey show` (#160).
 */
export function threadMedia(items: TimelineItem[]): MediaRef[] {
  const out: MediaRef[] = [];
  const seen = new Set<string>();
  const add = (ref: MediaRef) => {
    const key = ref.source.at === "url" ? `u:${ref.source.url}` : `f:${ref.source.path}`;
    // The same picture shown twice is one thumb. A streaming reply re-sends its
    // own text, and a note can name a file a message already carried.
    if (seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };
  const fromFiles = (files: Attachment[] | undefined, itemId: string) => {
    for (const f of files ?? []) {
      const kind = attachmentKind(f);
      if (kind !== "image" && kind !== "video") continue;
      // `path`, never `name`. The `/file` route resolves what it is given and
      // demands the answer sit inside that thread's store, so a bare name lands
      // outside it and the daemon refuses the request — correctly. The name is
      // what a reader is shown; the path is what fetches the bytes.
      if (!f.path) continue;
      add({ kind, source: { at: "file", path: f.path }, label: f.name, itemId });
    }
  };
  for (const item of items) {
    if (item.kind === "user") { fromFiles(item.attachments, item.id); continue; }
    if (item.kind === "note") { fromFiles(item.files, item.id); continue; }
    if (item.kind !== "assistant") continue;
    for (const m of item.text.matchAll(MEDIA_IN_TEXT)) {
      const url = m[2] ?? m[3] ?? m[4];
      if (!url) continue;
      const kind = mediaKind(url);
      if (!kind) continue;
      add({ kind, source: { at: "url", url }, label: m[1] || url.split("/").pop() || url, itemId: item.id });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The desktop layout (#342)
// ---------------------------------------------------------------------------

/**
 * The default window width, in CSS pixels, from which the page shows two
 * panes: the list as a sidebar, and the open thread beside it. Below it, the
 * page is the phone layout, with one screen at a time. The reader can change
 * it on the settings page (`LayoutPrefs.wideFrom`).
 */
export const WIDE_MIN_PX = 700;

/** The widths the settings page offers for the start of the two panes. */
export const WIDE_FROM_CHOICES = [600, 700, 800, 900, 1024, 1280] as const;

/** The limits of the sidebar width that the reader can set, in CSS pixels. */
export const SIDEBAR_MIN_PX = 200;
export const SIDEBAR_MAX_PX = 480;

/**
 * The layout of the page on this device.
 *
 * - `wideFrom`: the window width from which the sidebar shows, or null for
 *   the phone layout at every width.
 * - `sidebarPx`: the width of the sidebar, or null for the automatic width
 *   (`autoSidebarPx`).
 * - `sidebarHidden`: the reader hid the sidebar. The main pane then takes the
 *   whole window while it shows a thread, an item or the settings.
 */
export interface LayoutPrefs {
  wideFrom: number | null;
  sidebarPx: number | null;
  sidebarHidden: boolean;
}

export const DEFAULT_LAYOUT: LayoutPrefs = { wideFrom: WIDE_MIN_PX, sidebarPx: null, sidebarHidden: false };

/**
 * The automatic width of the sidebar for a window width: 240 px below 900 px,
 * so the transcript keeps most of a narrow window, 280 px below 1280 px, and
 * 320 px from 1280 px. `app.css` holds the same three steps.
 */
export function autoSidebarPx(windowPx: number): number {
  return windowPx < 900 ? 240 : windowPx < 1280 ? 280 : 320;
}

/**
 * Read the layout that `localStorage` keeps. A value that is missing, broken
 * or out of range gives the default for that field, so a value from a newer
 * covey never breaks the page.
 */
export function readLayoutPrefs(raw: string | null): LayoutPrefs {
  let o: unknown = null;
  try { o = raw ? JSON.parse(raw) : null; } catch { o = null; }
  const r = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
  const px = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v) : undefined);
  const wideFrom = r.wideFrom === null ? null : px(r.wideFrom, 320, 4000) ?? DEFAULT_LAYOUT.wideFrom;
  const sidebarPx = px(r.sidebarPx, SIDEBAR_MIN_PX, SIDEBAR_MAX_PX) ?? null;
  return { wideFrom, sidebarPx, sidebarHidden: r.sidebarHidden === true };
}

/** The one line under the layout settings, so the reader knows what each number means here. */
export function layoutNote(prefs: LayoutPrefs, windowPx: number): string {
  const w = Math.round(windowPx);
  if (prefs.wideFrom === null) return `This window is ${w} px wide. The page shows one screen at a time at every width.`;
  const side = prefs.sidebarPx ?? autoSidebarPx(w);
  return w >= prefs.wideFrom
    ? `This window is ${w} px wide, so the sidebar shows, ${side} px wide.${prefs.sidebarHidden ? " It is hidden beside an open thread." : ""}`
    : `This window is ${w} px wide, so the page shows one screen at a time. The sidebar shows from ${prefs.wideFrom} px.`;
}

/** The route of the settings page. It is a route, so the back control closes the page. */
export const SETTINGS_HASH = "#/settings";

export function isSettingsHash(hash: string): boolean {
  return hash === SETTINGS_HASH;
}

/** What the main pane shows. The narrow layout has one pane, and `Layout.main` is null when the list fills it. */
export type MainPane = "thread" | "item" | "settings" | "summary";

export interface Layout {
  /** The list is on the screen: as the whole page when narrow, as the sidebar when wide. */
  list: boolean;
  /** What the pane beside the list shows, or null when the list is the whole page. */
  main: MainPane | null;
  /** The settings page is inside the list. Only the narrow layout does this. */
  listSettings: boolean;
  /**
   * The panel place the list shows. Undefined is every place: the narrow
   * layout has no summary pane, so both places go at the top of the list.
   */
  listPanels: PanelPlace | undefined;
}

/**
 * Which screens are on the page, and where.
 *
 * Narrow, one screen: an issue or a pull request, else the settings, else the
 * open thread, else the list. Wide, the list is the sidebar, and the main pane
 * shows the same order of things, with the summary panels when nothing is
 * open. The reader can hide the sidebar beside an open screen.
 */
export function layoutOf(s: State): Layout {
  if (s.wide) {
    const main: MainPane = s.item ? "item" : s.showAddresses ? "settings" : s.view ? "thread" : "summary";
    // A hidden sidebar hides only beside something open: with nothing open,
    // the list is the one way to open a thread, so it stays.
    return { list: main === "summary" || !s.layout.sidebarHidden, main, listSettings: false, listPanels: "sidebar" };
  }
  if (s.item) return { list: false, main: "item", listSettings: false, listPanels: undefined };
  if (s.showAddresses) return { list: true, main: null, listSettings: true, listPanels: undefined };
  if (s.view) return { list: false, main: "thread", listSettings: false, listPanels: undefined };
  return { list: true, main: null, listSettings: false, listPanels: undefined };
}

/**
 * The thread above (`-1`) or below (`1`) the open one, in the order of the
 * list, for alt+up and alt+down. A folded project hides its threads, so they
 * are not stops. The walk stops at each end and does not wrap. With no thread
 * open, down gives the first thread and up the last.
 */
export function neighbourThread(s: State, step: -1 | 1): ThreadRef | null {
  const refs = projectRows(s).filter((r) => !s.folded.has(r.key)).flatMap((r) => r.threads);
  if (refs.length === 0) return null;
  const v = s.view;
  const at = v ? refs.findIndex((r) => r.machine === v.machine && r.thread.id === v.threadId) : -1;
  if (at < 0) return step > 0 ? refs[0]! : refs[refs.length - 1]!;
  return refs[at + step] ?? null;
}
