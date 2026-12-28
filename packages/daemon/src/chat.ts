/**
 * The covey chat (#247): a thread where the reader talks to covey about covey
 * as a whole, rather than about one project.
 *
 * It is an ordinary thread of a local project that the daemon makes itself
 * (`COVEY_CHAT_LOCAL_ID`), so the transcript, the drops, the phone, the
 * notifications and `covey timer` all work with no new code. Two things make
 * it different, and both are here:
 *
 * - **The admin tier.** Its session gets `COVEY_ADMIN_KEY`, a key the daemon
 *   makes when it starts and gives to no other session. `covey admin` passes
 *   it back at `hello`, and the server accepts the claim over loopback alone —
 *   the same kind of gate as `secrets.env`, because the daemon works the fact
 *   out for itself instead of being told. An ordinary thread has no key, so its
 *   `admin.command` is refused by name.
 * - **The approval.** A command that deletes something waits on the reader,
 *   as an approval item in the chat's own conversation. That is the item a
 *   tool call raises, so every client already paints it and already answers
 *   it with `approval.respond`.
 *
 * There are three levels of chat (`chatLevel`): the covey chat, a fleet chat and
 * a project chat. They are one feature and differ in reach. Each chat has a key
 * of its own (`chatKey`), so the daemon knows from the key which chat asks, and
 * never from what the client says. A project chat acts on its own project and
 * on nothing else (`projectReachError`).
 *
 * The tier is a gate on covey's admin verbs and not a sandbox. An agent runs
 * as the reader's own user, on the reader's own machine, and a program that
 * sets out to get round covey can do what the reader's shell can do.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { ADMIN_COMMANDS, ADMIN_DESTRUCTIVE, type Command } from "@covey/protocol";

export { describeDestructive } from "@covey/client";

/** The environment name of the admin key, in the chat session and nowhere else. */
export const ADMIN_KEY_ENV = "COVEY_ADMIN_KEY";

/**
 * The environment without an admin key. A daemon that an agent of the covey
 * chat started — a throwaway one, for a test — inherits that agent's key, and
 * the sessions it starts must not: the key is not theirs, and a session that
 * holds one is a session that reads as the chat.
 */
export function withoutAdminKey(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!(ADMIN_KEY_ENV in env)) return env;
  const { [ADMIN_KEY_ENV]: _gone, ...rest } = env;
  return rest;
}

/** The client name `covey admin` gives at `hello`, and the one the daemon records on what it makes. */
export const CHAT_CLIENT = "covey chat";

/** True when `given` is the daemon's key. In constant time, because it is a key. */
export function adminKeyMatches(key: string, given: unknown): boolean {
  if (typeof given !== "string" || given.length !== key.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(key));
}

/**
 * The admin key of one chat: the daemon's secret, mixed with the id of the
 * chat's project. So each chat has its own, and the daemon keeps no list.
 */
export function chatKey(secret: string, projectId: string): string {
  return createHmac("sha256", secret).update(projectId).digest("hex");
}

/**
 * Why a project chat may not send this command, or `null` when it may. The
 * command must act on the chat's own project or on a thread of it.
 * `projectOf` answers the project of a thread, or null.
 */
export function projectReachError(cmd: Command, own: { id: string; chat: string; title: string }, projectOf: (threadId: string) => string | null): string | null {
  const outside = `this is the chat of the project ${own.title}, and it acts on that project only. Ask the fleet chat or the covey chat for the rest`;
  if (cmd.type === "project.delete" && cmd.projectId === own.id) return `a project chat goes with its project, so it cannot delete ${own.title}. Ask the reader to do it, or the covey chat`;
  if (cmd.type === "model.apply") return cmd.scope === "project" && cmd.projectId === own.id ? null : outside;
  if ("projectId" in cmd) return cmd.projectId === own.id ? null : outside;
  // The chat may speak in its own conversation: a failed move of the chat is told there (`adminChat.ts`).
  if (cmd.type === "turn.send" && projectOf(cmd.threadId) === own.chat) return null;
  if ("threadId" in cmd) return projectOf(cmd.threadId) === own.id ? null : outside;
  return outside;
}

/** Why `admin.command` refuses a connection that holds no admin key. */
export function adminRefusal(callerThread: string): string {
  const who = callerThread ? `this thread (${callerThread.slice(0, 8)}) is an ordinary thread` : "this connection is not the covey chat";
  return `covey admin answers the covey chat only, and ${who}. Ask the reader to do it, or to do it from the covey chat`;
}

/** Why a command is not one the chat may send, or `null` when it is. */
export function adminCommandError(type: string, cmd?: object): string | null {
  if (type === "machine.settings" && cmd) {
    // Only the decision model: a bind address or a web switch is the reader's own.
    const other = Object.keys(cmd).filter((k) => !["type", "commandId", "decisions"].includes(k));
    if (other.length > 0 || !("decisions" in cmd)) return `the covey chat may change the decision model on a machine and nothing else (not ${other.join(", ") || "this"})`;
  }
  if ((ADMIN_COMMANDS as readonly string[]).includes(type)) return null;
  return `${type} is not an admin command. The admin commands are ${ADMIN_COMMANDS.join(", ")}`;
}

/** True for a command that waits on the reader's approval first. */
export function adminIsDestructive(type: string): boolean {
  return (ADMIN_DESTRUCTIVE as readonly string[]).includes(type);
}

/**
 * The covey commands the chat runs with no approval (#320): each one only
 * reads. A new reader's first question took three approvals and more than two
 * minutes, all of it a wait on `y` for commands that change nothing.
 *
 * They go to Claude Code as permission rules (`allowedTools`), so Claude
 * Code's own parser reads the command line: a rule for `covey setup` does not
 * allow `covey setup; rm -rf x`, because each part of a compound command must
 * match a rule of its own. `:*` lets arguments follow, so `--on <machine>`
 * after the verb still reads with no approval.
 *
 * Every verb that writes still asks, and a delete still asks through
 * `adminAsk` as well. `covey info` is here because it prints no token in a
 * session (`tokenHidden`, #319). `covey threads get` is not here, because
 * `--out` writes a file.
 */
export const CHAT_READ_COMMANDS: readonly string[] = [
  "covey admin machines",
  "covey admin projects:*",
  "covey admin extensions:*",
  "covey admin extension list:*",
  "covey threads",
  "covey threads --all",
  "covey threads --fleet",
  "covey threads --fleet --all",
  "covey threads read:*",
  "covey threads files:*",
  "covey threads --fleet read:*",
  "covey threads --fleet files:*",
  "covey files",
  "covey setup",
  "covey events:*",
  "covey sync",
  "covey info:*",
  "covey env",
  "covey timer",
  "covey answer",
  "covey check-in",
  "covey --help",
  "covey help:*",
];

/** The same commands as Claude Code permission rules. */
export const CHAT_READ_RULES: readonly string[] = CHAT_READ_COMMANDS.map((c) => `Bash(${c})`);
