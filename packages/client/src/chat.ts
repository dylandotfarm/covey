/**
 * Where the covey chat lives (#247), as one answer every client reads.
 *
 * There are three levels (`ChatScope`): the covey chat, a chat for a fleet and
 * a chat for a project. Each is on a machine the reader chooses. The daemon
 * makes the chat itself on `chat.open` or `chat.openScoped`, so what a client
 * decides is only which machine to ask:
 *
 * - a machine in the scope that already holds the chat is asked, so a reader
 *   on the phone and a reader at the terminal land in one conversation;
 * - else one machine connected is asked, because there is nothing to choose;
 * - else the reader chooses, because the chat's files and its admin tier stay
 *   on the machine it starts on.
 *
 * Pure, and the TUI, the page and the phone all read it, so the three clients
 * open the same conversation.
 */
import { chatLevel, type Command, type Project, type Thread } from "@covey/protocol";
import { fleetKey } from "./fleets.js";

/** One machine, as this rule needs to see it. */
export interface ChatMachine {
  /** The client's own key for the machine. */
  key: string;
  connected: boolean;
  /** The fleet the machine says it is in. */
  fleet: string;
  projects: Iterable<Project>;
}

export type ChatTarget =
  /** Ask this machine: it holds the chat, or it is the only one there is. */
  | { kind: "open"; key: string }
  /**
   * A machine of the fleet holds the chat and is not connected. Nothing is
   * asked: a second chat on another machine would split the conversation in
   * two, and the first one is back when its machine is.
   */
  | { kind: "away"; key: string }
  /** The reader picks one of these, in the order given. */
  | { kind: "choose"; keys: string[] }
  /** No machine of the fleet is connected. */
  | { kind: "none" };

/**
 * What a chat is about, and so how far it reaches. The three are one feature:
 * the covey chat reaches every fleet, a fleet chat reaches one, and a project
 * chat reaches one project on every machine that pools it.
 */
export type ChatScope =
  /** `fleet` is the reader's own: a chat there is preferred, and a new one starts there. */
  | { level: "covey"; fleet: string }
  | { level: "fleet"; fleet: string }
  /** `title` names the project in a sentence; `members` is its pool, one project id for each machine. */
  | { level: "project"; fleet: string; title: string; members: { key: string; projectId: string }[] };

/** The hidden project that holds the chat of `scope` on machine `key`, or undefined when it holds none. */
export function chatProjectOf(projects: Iterable<Project>, scope: ChatScope, key: string): Project | undefined {
  const about = scope.level === "project" ? scope.members.find((m) => m.key === key)?.projectId : undefined;
  if (scope.level === "project" && !about) return undefined;
  for (const p of projects) if (chatLevel(p) === scope.level && p.chatOf === about && !p.movedTo) return p;
  return undefined;
}

/** The conversation a chat's row opens: the live thread somebody wrote to last. */
export function chatThreadOf(threads: Iterable<Thread>, projectId: string): Thread | null {
  let best: Thread | null = null;
  const at = (t: Thread) => t.lastMessageAt ?? t.createdAt;
  for (const t of threads) {
    if (t.projectId !== projectId || t.archivedAt || t.movedTo) continue;
    if (!best || at(t) > at(best)) best = t;
  }
  return best;
}

/** Which machine to ask for the chat of `scope`. A plain name is the covey chat of a reader in that fleet. */
export function chatTarget(machines: ChatMachine[], where: ChatScope | string): ChatTarget {
  const scope: ChatScope = typeof where === "string" ? { level: "covey", fleet: where } : where;
  const inFleet = machines.filter((m) => fleetKey(m.fleet) === fleetKey(scope.fleet));
  const mine = scope.level === "project" ? inFleet.filter((m) => scope.members.some((x) => x.key === m.key)) : inFleet;
  const live = mine.filter((m) => m.connected);
  const holds = (m: ChatMachine) => chatProjectOf(m.projects, scope, m.key) !== undefined;
  const others = scope.level === "covey" ? machines.filter((m) => !inFleet.includes(m)) : [];
  const holder = live.find(holds);
  if (holder) return { kind: "open", key: holder.key };
  const away = mine.find(holds);
  if (away) return { kind: "away", key: away.key };
  // The covey chat reaches every fleet, so one in another fleet is still the one.
  const far = others.find((m) => m.connected && holds(m)) ?? others.find(holds);
  if (far) return { kind: far.connected ? "open" : "away", key: far.key };
  if (live.length === 0) return { kind: "none" };
  if (live.length === 1) return { kind: "open", key: live[0]!.key };
  return { kind: "choose", keys: live.map((m) => m.key) };
}

/** The daemon call that opens the chat of `scope` on machine `key`. */
export function chatOpenCall(scope: ChatScope, key: string): { method: "chat.open" | "chat.openScoped"; params: { projectId?: string } } {
  if (scope.level === "covey") return { method: "chat.open", params: {} };
  const projectId = scope.level === "project" ? scope.members.find((m) => m.key === key)?.projectId : undefined;
  return { method: "chat.openScoped", params: projectId ? { projectId } : {} };
}

/** What a sentence calls the chat of `scope`. */
export function chatName(scope?: ChatScope): string {
  if (!scope || scope.level === "covey") return "covey chat";
  return scope.level === "fleet" ? `chat of the fleet ${scope.fleet}` : `chat of ${scope.title}`;
}

/** The sentence for a scope with no machine to ask. */
export const CHAT_OFFLINE = "No machine of this fleet is connected, so there is no covey chat to open";
export function chatOfflineError(scope?: ChatScope): string {
  if (!scope || scope.level === "covey") return CHAT_OFFLINE;
  return `No machine of ${scope.level === "fleet" ? "this fleet" : "this project"} is connected, so covey cannot open the ${chatName(scope)}`;
}

/** The sentence for a chat whose machine is not connected. */
export function chatAwayError(machine: string, scope?: ChatScope): string {
  return `The ${chatName(scope)} is on ${machine}, which is not connected. It opens again when ${machine} is back`;
}

/** The title of the pick, when the reader chooses where the chat starts. */
export const CHAT_CHOOSE = "Start the covey chat on which machine? Its files and its admin tier stay there";
export function chatChoose(scope?: ChatScope): string {
  return CHAT_CHOOSE.replace("covey chat", chatName(scope));
}

/**
 * What a daemon that predates the chat answers, in words a reader can act on.
 * `unknown method chat.open` reads as a bug in covey; this reads as an update.
 */
export function chatOpenError(message: string, machine: string, scope?: ChatScope): string {
  return /unknown method chat\.open/.test(message)
    ? `${machine} runs a covey from before the ${!scope || scope.level === "covey" ? "covey" : scope.level} chat: update it, then open the chat again`
    : `could not open the ${chatName(scope)} on ${machine}: ${message}`;
}

/**
 * The line the approval for an admin delete shows (#247). It names what goes
 * and how much goes with it, because "delete project" over a project of forty
 * threads is not the question the reader thinks they are answering.
 *
 * `machine` names another machine of the fleet, when the delete is to happen
 * there: the approval is always in the chat's own conversation, so it has to
 * say where the thing it deletes is. The daemon and `covey admin --on` both
 * read this, so a delete here and a delete there ask in the same words.
 */
export function describeDestructive(
  cmd: Command,
  look: { project(id: string): Project | null; thread(id: string): Thread | null; threadsOf(projectId: string): number; hasChat?(projectId: string): boolean },
  machine?: string,
): string {
  const where = machine ? `on ${machine}` : "on this machine";
  if (cmd.type === "project.delete") {
    const p = look.project(cmd.projectId);
    if (!p) return `Delete the project ${cmd.projectId}, which ${machine ?? "this machine"} does not hold`;
    const n = look.threadsOf(p.id);
    const threads = `its ${n} thread${n === 1 ? "" : "s"}`;
    // The project's chat goes with it, and it is not one of the threads the reader sees counted.
    return `Delete the project ${p.title}${look.hasChat?.(p.id) ? `, ${threads} and its project chat` : ` and ${threads}`} ${where}, with their transcripts and worktrees`;
  }
  if (cmd.type === "thread.delete") {
    const t = look.thread(cmd.threadId);
    if (!t) return `Delete the thread ${cmd.threadId}, which ${machine ?? "this machine"} does not hold`;
    const p = look.project(t.projectId);
    return `Delete the thread "${t.title}"${p ? ` of ${p.title}` : ""}${machine ? ` ${where}` : ""}, with its transcript and worktree`;
  }
  return cmd.type;
}
