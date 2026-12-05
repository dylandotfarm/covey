/**
 * Moving the covey chat to another machine of its fleet (#270).
 *
 * The chat lives on the machine where it started, and `chatTarget` opens the
 * machine that holds its project. A move therefore has to do two things the
 * move of an ordinary thread does not: put a *chat* on the target, which makes
 * its own chat project and gives the new session its own admin key, and take
 * the old project away, so that the old machine stops counting as the holder.
 *
 * The plan is pure, and the TUI and `covey admin chat move` both read it, so
 * the two refuse in the same words. The move is written against `ChatCall`
 * and not against a client, because the CLI holds a bare socket and the TUI
 * holds a `MachineClient`, and no daemon dials a daemon.
 */
import { isChatProject, threadIsBusy, MAX_THREAD_FILE_BYTES, type PathEntry, type Project, type Thread, type ThreadExport } from "@covey/protocol";
import { fleetKey, fleetOf } from "./fleets.js";
import { uuid } from "./uuid.js";

/** One machine of the move, as the plan needs to see it. */
export interface ChatSide {
  name: string;
  machineId: string;
  /** The fleet the machine says it is in, as `MachineSettings.fleet` holds it. */
  fleet: string | null | undefined;
  projects: readonly Project[];
  threads: readonly Thread[];
}

/** What a move will do, worked out before anything is sent. */
export interface ChatMovePlan {
  thread: Thread;
  project: Project;
  /** The chat is working now. The TUI refuses, and the chat's own command waits. */
  busy: boolean;
  /** What the reader is asked. */
  summary: string;
}

/** The most the files of a chat may weigh, all together, for a move. */
export const MAX_CHAT_MOVE_BYTES = 48 * 1024 * 1024;
/** The most files of a chat a move carries. */
export const MAX_CHAT_MOVE_FILES = 2000;

/**
 * Whether the chat on `from` may move to `to`, by name. `want` is the thread
 * the caller means, when it knows one: a chat that was started twice has
 * two live threads, and the move is of the one the reader spoke to last
 * unless the caller says which.
 */
export function planChatMove(from: ChatSide, to: ChatSide, want?: string): ChatMovePlan | { error: string } {
  if (from.machineId === to.machineId) return { error: `the covey chat is already on ${to.name}` };
  if (fleetKey(fleetOf(from.fleet)) !== fleetKey(fleetOf(to.fleet))) {
    return { error: `${to.name} is in the fleet ${fleetKey(fleetOf(to.fleet))}, and the covey chat of ${from.name} belongs to the fleet ${fleetKey(fleetOf(from.fleet))}. There is one chat for each fleet, and it moves inside its own. Nothing was changed` };
  }
  const project = from.projects.find(isChatProject);
  const live = project ? from.threads.filter((t) => t.projectId === project.id && !t.archivedAt && !t.movedTo) : [];
  const thread = live.find((t) => t.id === want) ?? [...live].sort((a, b) => (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt))[0];
  if (!project || !thread) return { error: `${from.name} holds no covey chat to move` };
  const held = to.projects.find(isChatProject);
  if (held) return { error: `${to.name} already holds a covey chat${held.archivedAt ? " (archived)" : ""}, so moving one there would make two. Nothing was changed` };
  return {
    thread, project, busy: threadIsBusy(thread),
    summary: `Move the covey chat from ${from.name} to ${to.name}. ${to.name} then holds the conversation and the chat's files. ${from.name}'s copy of the chat is deleted, with its transcript. The files stay on disk in ${project.workspaceRoot}`,
  };
}

/** What a move needs of a connection: one call, with an optional time limit. */
export interface ChatCall {
  call(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
}

/** One file of the chat, as it travels. */
interface ChatFile { path: string; bytes: string }

/** The store of a thread, which moves with the chat under the new thread's id. */
const storeOf = (id: string) => `.covey/threads/${id}/files`;

/**
 * Every file of the chat's directory, read before anything is sent, so a
 * file that cannot go refuses the move while nothing has changed. The covey
 * directory is the exception: of it, only this thread's own store goes.
 */
export async function readChatFiles(src: ChatCall, threadId: string): Promise<ChatFile[]> {
  const out: ChatFile[] = [];
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    const r = (await src.call("thread.listDir", { threadId, dir })) as { entries: PathEntry[]; truncated: boolean };
    if (r.truncated) throw new Error(`${dir || "the chat's directory"} holds too many entries to move. Put some of them away and ask again`);
    for (const e of r.entries) {
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (!dir && e.name === ".covey") continue;
      if (e.isDir) { await walk(path); continue; }
      const f = (await src.call("thread.readFile", { threadId, path })) as { bytes: string; size: number; truncated: boolean };
      if (f.truncated) throw new Error(`${path} weighs ${f.size} bytes, and a move carries ${MAX_THREAD_FILE_BYTES} at most for one file. Move it out of the chat's directory and ask again`);
      total += f.size;
      if (out.length >= MAX_CHAT_MOVE_FILES) throw new Error(`the chat's directory holds more than ${MAX_CHAT_MOVE_FILES} files, which is more than a move carries`);
      if (total > MAX_CHAT_MOVE_BYTES) throw new Error(`the chat's files weigh more than ${Math.round(MAX_CHAT_MOVE_BYTES / 1048576)} MB, which is more than a move carries`);
      out.push({ path, bytes: f.bytes });
    }
  };
  await walk("");
  await walk(storeOf(threadId));
  return out;
}

/** What a finished move says: the new thread, and how many files came with it. */
export interface ChatMoved { threadId: string; files: number }

/**
 * Move the chat. The order is the safety: read everything, then write to the
 * target, then delete from the source. A failure before the delete leaves the
 * source whole, and the error says what the target holds by then. The delete
 * is a plain `command` on a connection that names no thread: the reader
 * answered for it before this ran, and the daemon refuses a delete from the
 * chat's own connection.
 */
export async function moveChat(
  src: ChatCall, dst: ChatCall, plan: ChatMovePlan, names: { from: string; to: string },
  /** The last step. The terminal's own delete is the default; `covey admin` passes the daemon's token check. */
  remove: () => Promise<unknown> = () => src.call("command", { type: "project.delete", projectId: plan.project.id, commandId: uuid() }),
): Promise<ChatMoved> {
  const files = await readChatFiles(src, plan.thread.id);
  const exp = (await src.call("thread.export", { threadId: plan.thread.id })) as ThreadExport;
  // An import may make the chat's directory, which is quick; a clone is never part of it.
  const landed = (await dst.call("thread.import", { export: exp })) as { threadId: string };
  let left = ` ${names.to} holds the chat as ${landed.threadId.slice(0, 8)}, and ${names.from} still holds the first copy.`;
  try {
    const old = storeOf(plan.thread.id);
    for (const f of files) {
      const path = f.path === old || f.path.startsWith(`${old}/`) ? `${storeOf(landed.threadId)}${f.path.slice(old.length)}` : f.path;
      await dst.call("chat.putFile", { threadId: landed.threadId, path, bytes: f.bytes });
    }
    left = ` ${names.to} holds the chat as ${landed.threadId.slice(0, 8)}, and ${names.from} still holds the first copy, because the delete did not go through.`;
    await remove();
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`${why}.${left}`.replace("..", "."));
  }
  return { threadId: landed.threadId, files: files.length };
}
