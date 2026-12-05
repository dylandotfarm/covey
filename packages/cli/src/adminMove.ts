/**
 * `covey admin thread move` and `covey admin project copy` (#258).
 *
 * A move crosses two machines, and no daemon dials another. So the CLI does
 * what the TUI's move does (`Store.moveThread`): it asks the source for
 * `thread.export`, gives the result to the destination's `thread.import`, and
 * tells the source `thread.markMoved`. The source is this machine or the
 * machine `--on` names, and the destination is the machine `--to` names. Both
 * are dialled with the fleet's token, as `covey admin --on` dials one.
 *
 * Three rules come from the TUI's move and hold here:
 *
 *  - A thread that is busy is refused, before anything is exported.
 *  - A destination project the reader put away is brought back first, so the
 *    thread never lands inside a fold.
 *  - A move takes the thread away from the source, so the reader is asked
 *    first, in the chat, as a delete is (`admin.ask`). The move goes only on a
 *    yes.
 *
 * A project is *copied*, never moved: the destination gains a member of the
 * project's pool and the source loses nothing. See `project.copy` in CLAUDE.md.
 */
import { projectPool } from "@covey/client";
import { threadIsBusy, type Command, type MachineInfo, type Project, type Thread, type ThreadExport } from "@covey/protocol";
import { findProject, findThread, type AdminSnapshot } from "./admin.js";
import type { Rpc } from "./loop.js";

/** One machine of a move: where to speak, what it is called, what it holds. */
export interface MoveSide {
  name: string;
  rpc: Rpc;
  info: MachineInfo;
  snap: AdminSnapshot;
}

/** What a move will do, worked out before anything is sent. */
export interface MovePlan {
  thread: Thread;
  /** The project it lands in, or null when the destination makes one. */
  project: Project | null;
  /** The destination project is archived and comes back first. */
  unarchive: boolean;
  /** What the reader is asked. */
  summary: string;
}

/**
 * The project the thread lands in. A named one wins; otherwise the same pool
 * (repository and base), then any project of the same repository — which is
 * the daemon's own fallback, resolved here so an archived one is seen.
 */
function destinationProject(src: Project | undefined, dst: AdminSnapshot, named?: string): Project | null | { error: string } {
  if (named) return findProject(dst, named);
  if (!src) return null;
  const pool = projectPool(src);
  const mine = dst.projects;
  if (pool) { const same = mine.find((p) => projectPool(p) === pool); if (same) return same; }
  if (src.repositoryIdentity) return mine.find((p) => p.repositoryIdentity === src.repositoryIdentity) ?? null;
  return null;
}

/** Pure: whether the thread may move, and the words that ask the reader. */
export function planMove(req: { thread: string; project?: string }, from: Pick<MoveSide, "name" | "snap">, to: Pick<MoveSide, "name" | "snap">): MovePlan | { error: string } {
  const thread = findThread(from.snap, req.thread);
  if ("error" in thread) return thread;
  if (thread.movedTo) return { error: `the thread ${thread.id.slice(0, 8)} was already moved` };
  if (threadIsBusy(thread)) return { error: `the thread ${thread.id.slice(0, 8)} is busy. Wait for its turn to end, or interrupt it, and move it then` };
  const srcProject = from.snap.projects.find((p) => p.id === thread.projectId);
  const project = destinationProject(srcProject, to.snap, req.project);
  if (project && "error" in project) return project;
  const where = project ? `the project ${project.title}${project.archivedAt ? " (which is archived, and comes back)" : ""}` : "a project that covey makes there";
  return {
    thread, project, unarchive: !!project?.archivedAt,
    summary: `Move the thread "${thread.title}" from ${from.name} to ${to.name}, into ${where}. ${from.name} no longer holds it`,
  };
}

/** Move one thread. The reader is asked on `here`, the chat's own machine. */
export async function moveThread(here: Rpc, from: MoveSide, to: MoveSide, req: { thread: string; project?: string }): Promise<string> {
  if (from.info.machineId === to.info.machineId) throw new Error(`the thread is already on ${to.name}`);
  const plan = planMove(req, from, to);
  if ("error" in plan) throw new Error(plan.error);
  await here.call("admin.ask", { summary: plan.summary, command: { type: "thread.archive", threadId: plan.thread.id, archived: true } satisfies Command });
  if (plan.unarchive) await to.rpc.call("command", { type: "project.archive", projectId: plan.project!.id, archived: false, commandId: crypto.randomUUID() });
  // What a failure after this point has already changed, in the words of its line.
  let left = plan.unarchive ? ` ${to.name} brought the project ${plan.project!.title} back from the archive, and it stays out of it.` : "";
  let landed: { threadId: string };
  try {
    const exp = (await from.rpc.call("thread.export", { threadId: plan.thread.id })) as ThreadExport;
    landed = (await to.rpc.call("thread.import", { export: exp, ...(plan.project ? { projectId: plan.project.id } : {}) })) as { threadId: string };
    left += ` The thread is now on ${to.name} as ${landed.threadId.slice(0, 8)}, and ${from.name} still holds the first copy.`;
    await from.rpc.call("thread.markMoved", { threadId: plan.thread.id, machineId: to.info.machineId, newThreadId: landed.threadId });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new Error(`${why}.${left || " Nothing changed on either machine."}`.replace("..", "."));
  }
  return `moved the thread ${plan.thread.id.slice(0, 8)} (${plan.thread.title}) from ${from.name} to ${to.name}, where it is ${landed.threadId.slice(0, 8)}`;
}

/**
 * A URL for a project that carries no credential, or null. The remote goes
 * as it is when nothing in it is secret (an ssh form, or an https URL with no
 * userinfo). A password or a token in the userinfo is the reader's own
 * credential, so it never leaves this machine: the URL is then built from the
 * repository's name, as `https://` plus `repositoryIdentity`, and each machine
 * works out its own way to clone it (`cloneUrlsFor`).
 */
export function cleanRemote(p: Pick<Project, "remoteUrl" | "repositoryIdentity">): string | null {
  const url = p.remoteUrl?.trim();
  if (url) {
    const m = /^([a-z+]+):\/\/([^/]*)@/i.exec(url);
    const secret = m ? (m[1]!.toLowerCase() !== "ssh" || m[2]!.includes(":")) : false;
    if (!secret) return url;
  }
  const id = p.repositoryIdentity;
  return id && /^[^/\s@:]+\.[^/\s@:]+\/[^\s@]+\/[^\s@]+$/.test(id) ? `https://${id}.git` : null;
}

/**
 * Give a machine a copy of a project: the same repository on the same base,
 * or the same local project by name. Nothing leaves the source, so nobody is
 * asked. A machine that already holds it is told so and nothing is made.
 */
export async function copyProject(from: MoveSide, to: MoveSide, word: string): Promise<string> {
  if (from.info.machineId === to.info.machineId) throw new Error(`the project is already on ${to.name}`);
  const p = findProject(from.snap, word);
  if ("error" in p) throw new Error(p.error);
  const pool = projectPool(p);
  const held = pool ? to.snap.projects.find((q) => projectPool(q) === pool) : undefined;
  if (held) throw new Error(`${to.name} already holds ${p.title} as ${held.title}${held.archivedAt ? " (archived)" : ""}`);
  let command: Command;
  if (p.kind === "local" && p.localId) command = { type: "project.create", local: p.localId, title: p.title };
  else {
    const url = cleanRemote(p);
    if (!url) throw new Error(`${p.title} has no URL that is safe to send to ${to.name}: its remote holds a credential, and covey never sends one across machines. Make the project there with covey admin --on ${to.name} project create --url <url>`);
    command = { type: "project.create", url, title: p.title, ...(p.baseBranch ? { baseBranch: p.baseBranch } : {}) };
  }
  await to.rpc.call("command", { ...command, commandId: crypto.randomUUID() });
  return `${to.name} now holds ${p.title}, as a member of the project's pool with ${from.name}`;
}
