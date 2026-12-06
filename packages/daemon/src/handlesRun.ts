/**
 * A `handles` run (#313): a command of an extension that may take its event
 * out of the batch, so that covey does less than it would do without it.
 *
 * A decision subtracts and never adds. The command can say that covey sends
 * no turn for its event. It cannot make covey do an act that covey would not
 * do: a merge of a pull request is still the `merge` action of the rules.
 *
 * This module holds the two parts that need no engine:
 * - `readVerdict` reads the last line of the command's output. Any line that
 *   is not the one shape is "not handled", so a script that crashes half way
 *   leaves covey's batch as it was.
 * - `pushBranch` is the push that covey does for a `worktree` run. Covey pushes
 *   the thread's own branch and nothing else, and undoes the command's commits
 *   when the push fails.
 */
import { gitTry, remoteEnv } from "./git.js";

/** What the command said, read strictly. */
export interface Verdict {
  handled: boolean;
  /** A line for the reader, in the thread's conversation. */
  note: string | null;
  /** A line for the agent, under the heading of the turn, when the event was not handled. */
  turn: string | null;
  /** The command asks covey to push the thread's branch. A `worktree` run only. */
  push: boolean;
  /** Why the output was not read as a verdict, when it was not. */
  unread: string | null;
}

const LINE_MAX = 500;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;
const clean = (x: unknown): string | null => {
  if (typeof x !== "string") return null;
  const one = x.replace(CONTROL, " ").replace(/\s+/gu, " ").trim();
  return one ? one.slice(0, LINE_MAX) : null;
};

/** The last line of output that is not empty, as a verdict. */
export function readVerdict(stdout: string): Verdict {
  const no = (unread: string): Verdict => ({ handled: false, note: null, turn: null, push: false, unread });
  const last = stdout.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
  if (!last) return no("the command printed nothing");
  let raw: unknown;
  try { raw = JSON.parse(last); } catch { return no("the last line of its output is not JSON"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return no("the last line of its output is not one JSON object");
  const o = raw as Record<string, unknown>;
  if (typeof o.handled !== "boolean") return no('the last line of its output has no "handled": true or false');
  return { handled: o.handled, note: clean(o.note), turn: clean(o.turn), push: o.push === true, unread: null };
}

const SAFE = /^[\w./-]+$/u;

/** A branch name covey passes to git: no option, no space, no glob. */
export function safeBranch(name: string): boolean {
  return SAFE.test(name) && !name.startsWith("-") && !name.includes("..");
}

export type PushResult =
  | { ok: true; head: string }
  | { ok: false; why: string; undone: boolean };

/**
 * Push the thread's own branch from its worktree. Covey refuses when the
 * branch is the base, when the worktree is not on the branch, or when a name
 * is not one covey passes to git. A push that fails undoes the commits made
 * since `before` with `reset --keep`, never `--hard`: an edit in the worktree
 * stays, and `--keep` refuses rather than write over it.
 */
export async function pushBranch(cwd: string, branch: string, base: string, before: string): Promise<PushResult> {
  const refuse = (why: string): PushResult => ({ ok: false, why, undone: false });
  if (!branch || !safeBranch(branch)) return refuse("the thread's branch is not known, or has a character covey does not pass to git");
  if (base && branch === base) return refuse(`the thread's branch is the base branch ${base}, and covey never pushes the base`);
  const git = (args: string[], timeout = 15_000, remote = false) => gitTry(cwd, args, timeout, remote ? remoteEnv() : undefined);
  const here = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!here.ok || here.out !== branch) return refuse(`the worktree is not on ${branch}`);
  // The branch itself, spelled out, and never `HEAD` alone: a bare push could
  // land on whatever upstream the worktree holds. No `--force`: git refuses a
  // push that is not a fast-forward, so a command cannot rewrite the branch.
  const pushed = await git(["push", "origin", `HEAD:refs/heads/${branch}`], 60_000, true);
  if (pushed.ok) {
    const head = await git(["rev-parse", "--short", "HEAD"]);
    return { ok: true, head: head.ok ? head.out : "" };
  }
  const undone = await git(["reset", "--keep", before]);
  return { ok: false, why: `the push failed: ${pushed.err}${undone.ok ? "" : "; the command's commits stay in the worktree, because an edit there touches the same files"}`, undone: undone.ok };
}
