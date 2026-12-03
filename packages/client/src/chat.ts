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
import { isChatProject, type Project } from "@covey/protocol";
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
  /** The reader picks one of these, in the order given. */
  | { kind: "choose"; keys: string[] }
  /** No machine of the fleet is connected. */
  | { kind: "none" };

/** Which machine of `fleet` to ask for its chat. */
export function chatTarget(machines: ChatMachine[], fleet: string): ChatTarget {
  const live = machines.filter((m) => m.connected && fleetKey(m.fleet) === fleetKey(fleet));
  const holder = live.find((m) => [...m.projects].some(isChatProject));
  if (holder) return { kind: "open", key: holder.key };
  if (live.length === 0) return { kind: "none" };
  if (live.length === 1) return { kind: "open", key: live[0]!.key };
  return { kind: "choose", keys: live.map((m) => m.key) };
}

/** The sentence for a fleet with no machine to ask. */
export const CHAT_OFFLINE = "No machine of this fleet is connected, so there is no covey chat to open";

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
