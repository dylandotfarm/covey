/**
 * The `newThread` action (#248, step 5): a thread in a named project, with the
 * brief from `data.brief` of the event. There are no templates: the rule names
 * the project, the event says what to do, and covey puts the one into the
 * other and nothing more.
 *
 * The project and the machine are covey's choice inside the action. A rule
 * names a project by its title, its id or its `owner/repo`, and this file says
 * which project of this machine that is, or why none is. It never guesses: a
 * name that fits two projects is refused by name, and so is a project in the
 * archive, because covey puts no new work inside a fold the reader is not in.
 * The covey chat's project is never found: its sessions hold the admin key.
 *
 * A daemon never dials another daemon, so the machine a rule names has to be
 * this one. A rule that names another machine fails by name and leaves a note,
 * and does not drop the event in silence: the reader moves the source, or the
 * rule, to that machine.
 */
import { projectPool } from "@covey/client";
import { isChatProject, type JournalEvent, type Project } from "@covey/protocol";

/** The most threads one batch of events may start: each one is a Claude session. */
export const MAX_THREADS_PER_BATCH = 20;

/** The longest brief covey sends as a first message. */
export const MAX_BRIEF_CHARS = 100_000;

/** The project of this machine that `ref` names, or the reason none is. */
export function findProject(projects: readonly Project[], ref: string): Project | { error: string } {
  const word = ref.trim().toLowerCase();
  // The covey chat is never a target. Its sessions get the admin key, and a
  // brief that a source printed must not reach a session with that key.
  const hits = projects.filter((p) => !isChatProject(p)).filter((p) => {
    const pool = projectPool(p);
    return p.id.toLowerCase() === word || p.title.toLowerCase() === word || (pool ? pool.toLowerCase() === word : false)
      || (p.repositoryIdentity ? p.repositoryIdentity.toLowerCase() === word : false) || (p.localId ? p.localId.toLowerCase() === word : false);
  });
  if (hits.length === 0) return { error: `this machine holds no project named ${ref}` };
  if (hits.length > 1) return { error: `${ref} names ${hits.length} projects on this machine (${hits.map((p) => p.title).join(", ")}); name it by its id` };
  const p = hits[0]!;
  if (p.archivedAt) return { error: `the project ${p.title} is archived, and covey puts no new work in it; unarchive it first` };
  return p;
}

/** Why the machine a rule names cannot be the one that runs the action, or null when it can. */
export function machineError(named: string | undefined, here: { id: string; name: string }): string | null {
  if (!named) return null;
  const n = named.trim().toLowerCase();
  if (n === here.id.toLowerCase() || n === here.name.toLowerCase()) return null;
  return `the rule names the machine ${named}, and this is ${here.name}. A daemon never starts a thread on another machine: make ${named} the owner of the source, or put the rule on ${named}`;
}

/** The brief of an event, or the reason it has none. */
export function briefOf(ev: JournalEvent): string | { error: string } {
  const b = (ev.data as Record<string, unknown>).brief;
  if (typeof b !== "string" || !b.trim()) return { error: `the event ${ev.kind}${"key" in ev && ev.key ? ` (key ${ev.key})` : ""} carries no data.brief, and a thread needs something to do` };
  if (b.length > MAX_BRIEF_CHARS) return { error: `the data.brief of ${ev.kind} is ${b.length} characters, and covey sends ${MAX_BRIEF_CHARS} at most` };
  return b;
}
