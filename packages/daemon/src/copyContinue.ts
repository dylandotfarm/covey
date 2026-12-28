/**
 * Going on with a conversation of a machine that is away.
 *
 * The copy becomes an ordinary export, so it lands through the same import a
 * move uses. What is here is what a move does not have: the other machine did
 * not agree to this and may still be at work, so its watch, its timer and its
 * wait on a limit stay there, the agent is told what it lost, and the two
 * machines settle later which copy stands.
 */
import { chatLevel, type ContinuedFrom, type CopySettleAnswer, type CopySettled, type CopyShell, type CopySource, type Project, type Thread, type ThreadExport, type TimelineItem } from "@covey/protocol";
import { cleanRemote } from "@covey/client";
import type { CopiedThread, Copies } from "./copies.js";

/** The copy of one conversation as `thread.import` and the import of a chat read it. */
export function copyExport(copies: Copies, source: { machineId: string; name: string }, held: CopiedThread): ThreadExport {
  const { project, thread } = held;
  return {
    version: 1, fromCopy: true, exportedAt: new Date().toISOString(), sourceMachineId: source.machineId, sourceMachineName: source.name,
    project: {
      title: project.title, workspaceRoot: project.workspaceRoot, repositoryIdentity: project.repositoryIdentity,
      ...(project.kind ? { kind: project.kind } : {}), ...(project.localId ? { localId: project.localId } : {}),
      ...(project.chatOf ? { chatOf: project.chatOf } : {}), ...(project.baseBranch ? { baseBranch: project.baseBranch } : {}),
      remoteUrl: cleanRemote({ remoteUrl: project.remoteUrl ?? null, repositoryIdentity: project.repositoryIdentity }),
    },
    thread: atRest(thread), items: copies.items(source.machineId, thread.id).items,
    transcripts: transcriptOf(copies, source.machineId, thread.id),
  };
}

function transcriptOf(copies: Copies, machine: string, id: string): ThreadExport["transcripts"] {
  const entries = copies.transcript(machine, id);
  return entries.length ? [{ subpath: "", entries }] : [];
}

/** A thread with nothing of the other machine's process on it: a spinner here would turn for ever. */
export function atRest(t: Thread): Thread {
  return {
    ...t, status: t.status === "error" ? "error" : "idle", pendingApprovals: 0, routedAsks: 0, queuedTurns: 0,
    latestTurn: t.latestTurn?.state === "running" ? { ...t.latestTurn, state: "interrupted" } : t.latestTurn,
  };
}

/** The threads of one machine: this one, or another as its copy shows it. */
export interface ThreadsOf { machineId: string; name: string; threads: Thread[] }

/** The thread that went on with a conversation of `from`, and the machine that holds it. */
export interface WentOn { machineId: string; name: string; thread: Thread }

/**
 * Which conversations of the machine `from` went on, and where. A machine that
 * is away can have two machines that hold its copy, so the threads of each one
 * count and not only the threads here. The first of `all` wins, which is this
 * machine. A thread that `diverged` does not count: the conversation of `from`
 * is one of its own again.
 */
export function wentOn(from: string, all: ThreadsOf[]): Map<string, WentOn> {
  const on = new Map<string, WentOn>();
  for (const { machineId, name, threads } of all) for (const thread of threads) {
    const c = thread.continuedFrom;
    if (c?.machineId === from && c.settled !== "diverged" && !on.has(c.threadId)) on.set(c.threadId, { machineId, name, thread });
  }
  return on;
}

/**
 * The items of an import, with a new id for each one that a thread here holds
 * already. An item id is unique in the whole database, so a second import of
 * one conversation would else take the rows away from the first.
 */
export function withFreeIds(items: TimelineItem[], taken: (id: string) => boolean, threadId: string): TimelineItem[] {
  const next = new Map(items.flatMap((i) => (taken(i.id) ? [[i.id, `${i.id}~${threadId}`] as const] : [])));
  if (next.size === 0) return items;
  return items.map((i) => ({ ...i, id: next.get(i.id) ?? i.id, ...(i.groupId ? { groupId: next.get(i.groupId) ?? i.groupId } : {}) }));
}

/** What a client paints for a machine that is away, with the conversations that went on elsewhere put away. */
export function copyShell(copies: Copies, source: CopySource, all: ThreadsOf[]): CopyShell {
  const on = wentOn(source.machineId, all);
  const threads = copies.threads(source.machineId).map((t) => {
    const at = on.get(t.id);
    return at ? { ...atRest(t), movedTo: { machineId: at.machineId, threadId: at.thread.id } } : atRest(t);
  });
  // A chat is held by its project, so the project says that it went too.
  const chats = new Map(threads.flatMap((t) => (t.movedTo ? [[t.projectId, t.movedTo.machineId] as const] : [])));
  const projects = copies.projects(source.machineId).map((p) => {
    const machineId = chatLevel(p) ? chats.get(p.id) : undefined;
    return machineId ? { ...p, movedTo: { machineId } } : p;
  });
  return { source, projects, threads };
}

/** The record the new thread keeps of where it came from. */
export function continuedFrom(exp: ThreadExport, original: Thread, t: Thread, conversation: string | null): ContinuedFrom {
  return {
    machineId: exp.sourceMachineId, machineName: exp.sourceMachineName, threadId: original.id,
    seq: exp.items.reduce((n, i) => Math.max(n, i.seq), 0),
    ...(original.latestTurn?.state === "running" ? { running: true } : {}),
    ...(original.watch?.state === "watching" ? { resumeWatch: true } : {}),
    preface: continuePreface(exp, t, conversation),
  };
}

/** What the agent is told, because it remembers a directory and commits that may not be here. */
export function continuePreface(exp: ThreadExport, t: Thread, conversation: string | null): string {
  const from = exp.sourceMachineName;
  const lines = [`covey: this conversation was on the machine ${from}, which cannot be reached now. It goes on here, on another machine, from a copy.`];
  if (t.worktreePath) {
    const same = exp.thread.branch && t.branch === exp.thread.branch;
    lines.push(same
      ? `You work in a new worktree on ${t.branch}, as it was last pushed. A change that was not committed and pushed is still on ${from} and is not here.`
      : `You work in a new worktree on ${t.branch}${exp.thread.branch ? `. The branch ${exp.thread.branch} was not on origin, so its commits are still on ${from}` : ""}.`);
  } else lines.push(`The files that were in the directory of this conversation are still on ${from}, unless they are in this directory too.`);
  if (conversation) lines.push(`You do not remember the conversation, because only its words were copied. Read them first: ${conversation}`);
  lines.push("Look at what is here before you rely on it, and make again what is missing when the work needs it. The conversation says what was done.");
  return lines.join("\n");
}

/** The conversation as text, for an agent that starts with no transcript. */
export function conversationText(title: string, items: TimelineItem[]): string {
  const out = [`# ${title}`, ""];
  for (const i of items) {
    if (i.kind === "user") out.push(i.system ? "## covey" : "## The reader", "", i.text, "");
    else if (i.kind === "assistant") out.push("## The agent", "", i.text, "");
    else if (i.kind === "tool") out.push(`- ${i.toolName}: ${i.summary}`, "");
  }
  return out.join("\n");
}

/**
 * Whether the machine that was away may put its own copy away. It went on by
 * itself when it holds an item that this copy does not, or ended a turn the
 * copy saw run. A note of covey is not work, and an item that was written
 * again keeps its `seq`, so neither counts.
 */
export function settleState(t: Thread | null, busy: boolean, base: { seq: number; running: boolean }, newer: TimelineItem[], isChat: boolean): CopySettled {
  if (!t || t.movedTo) return "gone";
  if (busy) return "busy";
  // A chat has one holder. The words this machine wrote alone stay on it.
  if (isChat) return "moved";
  const ended = base.running && t.latestTurn?.state === "completed";
  return ended || newer.some((i) => i.seq > base.seq && i.kind !== "note") ? "diverged" : "moved";
}

/** What the thread here says once the other machine answered. */
export function settledNote(answer: CopySettleAnswer, from: string, original: Thread["id"], t: Thread, isChat: boolean): string {
  if (answer.state === "diverged") return `${from} is back, and it went on with this conversation too. Both copies stay. Read the other one with \`covey threads read ${original.slice(0, 8)}\`.`;
  if (answer.state === "gone") return goneNote(answer.movedTo, from, t, isChat);
  const branch = t.worktreePath ? t.branch : null;
  return `${from} is back, and it put its copy of this conversation away. The conversation goes on here.${branch ? ` A commit that was not pushed is still on ${from}, on the branch ${branch}.` : ""}`;
}

/** Two machines can go on with one conversation when neither sees the other, and the first to settle has it. */
function goneNote(to: CopySettleAnswer["movedTo"], from: string, t: Thread, isChat: boolean): string {
  const watch = t.continuedFrom?.resumeWatch && t.watch ? ` This machine does not watch the pull request. To watch it from here, run \`covey pr watch ${t.watch.number}\`.` : "";
  if (!to) return `${from} is back, and it does not hold this conversation any more. The conversation goes on here.${watch}`;
  const read = `Read the other one with \`covey threads read ${to.threadId.slice(0, 8)}\`.`;
  if (isChat) return `${from} is back, and this chat went on on ${to.machineName} too. A chat has one place, so covey uses the one on ${to.machineName} and puts this one away. Its words stay here.`;
  return `${from} is back, and this conversation went on on ${to.machineName} too. Both copies stay. ${read}${watch}`;
}
