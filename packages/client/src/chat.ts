/**
 * Where the covey chat lives (#247), as one answer every client reads.
 *
 * There is one chat for each fleet, on a machine the reader chooses. The
 * daemon makes the chat itself on `chat.open`, so what a client decides is
 * only which machine to ask:
 *
 * - a machine of the fleet that already holds the chat is asked, so a reader
 *   on the phone and a reader at the terminal land in one conversation;
 * - else one machine connected is asked, because there is nothing to choose;
 * - else the reader chooses, because the chat's files and its admin tier stay
 *   on the machine it starts on.
 *
 * Pure, and the TUI, the page and the phone all read it, so the three clients
 * open the same conversation.
 */
import { isChatProject, type Command, type Project, type Thread } from "@covey/protocol";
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

/** Which machine of `fleet` to ask for its chat. */
export function chatTarget(machines: ChatMachine[], fleet: string): ChatTarget {
  const inFleet = machines.filter((m) => fleetKey(m.fleet) === fleetKey(fleet));
  const live = inFleet.filter((m) => m.connected);
  const holds = (m: ChatMachine) => [...m.projects].some(isChatProject);
  const holder = live.find(holds);
  if (holder) return { kind: "open", key: holder.key };
  const away = inFleet.find(holds);
  if (away) return { kind: "away", key: away.key };
  if (live.length === 0) return { kind: "none" };
  if (live.length === 1) return { kind: "open", key: live[0]!.key };
  return { kind: "choose", keys: live.map((m) => m.key) };
}

/** The sentence for a fleet with no machine to ask. */
export const CHAT_OFFLINE = "No machine of this fleet is connected, so there is no covey chat to open";

/** The sentence for a chat whose machine is not connected. */
export function chatAwayError(machine: string): string {
  return `The covey chat is on ${machine}, which is not connected. It opens again when ${machine} is back`;
}

/** The title of the pick, when the reader chooses where the chat starts. */
export const CHAT_CHOOSE = "Start the covey chat on which machine? Its files and its admin tier stay there";

/**
 * What a daemon that predates the chat answers, in words a reader can act on.
 * `unknown method chat.open` reads as a bug in covey; this reads as an update.
 */
export function chatOpenError(message: string, machine: string): string {
  return /unknown method chat\.open/.test(message)
    ? `${machine} runs a covey from before the covey chat: update it, then open the chat again`
    : `could not open the covey chat on ${machine}: ${message}`;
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
  look: { project(id: string): Project | null; thread(id: string): Thread | null; threadsOf(projectId: string): number },
  machine?: string,
): string {
  const where = machine ? `on ${machine}` : "on this machine";
  if (cmd.type === "project.delete") {
    const p = look.project(cmd.projectId);
    if (!p) return `Delete the project ${cmd.projectId}, which ${machine ?? "this machine"} does not hold`;
    const n = look.threadsOf(p.id);
    return `Delete the project ${p.title} and its ${n} thread${n === 1 ? "" : "s"} ${where}, with their transcripts and worktrees`;
  }
  if (cmd.type === "thread.delete") {
    const t = look.thread(cmd.threadId);
    if (!t) return `Delete the thread ${cmd.threadId}, which ${machine ?? "this machine"} does not hold`;
    const p = look.project(t.projectId);
    return `Delete the thread "${t.title}"${p ? ` of ${p.title}` : ""}${machine ? ` ${where}` : ""}, with its transcript and worktree`;
  }
  return cmd.type;
}
