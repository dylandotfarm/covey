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
 * The tier is a gate on covey's admin verbs and not a sandbox. An agent runs
 * as the reader's own user, on the reader's own machine, and a program that
 * sets out to get round covey can do what the reader's shell can do.
 */
import { timingSafeEqual } from "node:crypto";
import { ADMIN_COMMANDS, ADMIN_DESTRUCTIVE, type Command, type Project, type Thread } from "@covey/protocol";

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

/** Why `admin.command` refuses a connection that holds no admin key. */
export function adminRefusal(callerThread: string): string {
  const who = callerThread ? `this thread (${callerThread.slice(0, 8)}) is an ordinary thread` : "this connection is not the covey chat";
  return `covey admin answers the covey chat only, and ${who}. Ask the reader to do it, or to do it from the covey chat`;
}

/** Why a command is not one the chat may send, or `null` when it is. */
export function adminCommandError(type: string): string | null {
  if ((ADMIN_COMMANDS as readonly string[]).includes(type)) return null;
  return `${type} is not an admin command. The admin commands are ${ADMIN_COMMANDS.join(", ")}`;
}

/** True for a command that waits on the reader's approval first. */
export function adminIsDestructive(type: string): boolean {
  return (ADMIN_DESTRUCTIVE as readonly string[]).includes(type);
}

/**
 * The line the approval shows. It names what goes and how much goes with it,
 * because "delete project" over a project of forty threads is not the question
 * the reader thinks they are answering.
 */
export function describeDestructive(cmd: Command, look: { project(id: string): Project | null; thread(id: string): Thread | null; threadsOf(projectId: string): number }): string {
  if (cmd.type === "project.delete") {
    const p = look.project(cmd.projectId);
    if (!p) return `Delete the project ${cmd.projectId}, which this machine does not hold`;
    const n = look.threadsOf(p.id);
    return `Delete the project ${p.title} and its ${n} thread${n === 1 ? "" : "s"} on this machine, with their transcripts and worktrees`;
  }
  if (cmd.type === "thread.delete") {
    const t = look.thread(cmd.threadId);
    if (!t) return `Delete the thread ${cmd.threadId}, which this machine does not hold`;
    const p = look.project(t.projectId);
    return `Delete the thread "${t.title}"${p ? ` of ${p.title}` : ""}, with its transcript and worktree`;
  }
  return cmd.type;
}
