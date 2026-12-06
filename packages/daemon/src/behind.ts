/**
 * The first decision of #206: the branch is behind its base, and the merge is
 * clean.
 *
 * Today that is a whole agent turn for three git commands. Here the daemon runs
 * them itself, when the decision model agrees, and tells the reader in a note.
 *
 * Four rules, each one a way this could do harm.
 * - **The commands are fixed.** The model answers `do` or `wake`. It chooses
 *   no argument.
 * - **It never pushes the base.** The push names the thread's own branch, and a
 *   branch equal to the base is refused before anything runs.
 * - **It never merges a pull request.** The merge here is a git merge of the
 *   base into the branch.
 * - **A conflict is the thread's.** A prediction that is not clean, a merge that
 *   fails, and a push that fails all leave the worktree as it was and wake the
 *   thread.
 * - **The worktree is the thread's.** The model takes seconds to answer, and a
 *   turn can start in that time. So the daemon checks again that the thread is
 *   idle, the worktree is clean and the head has not moved before it merges. A failed push undoes the
 *   merge with `reset --keep`, never `--hard`: an edit made meanwhile stays.
 */
import { decisionThreshold, type DecisionSettings } from "@covey/protocol";
import { gitTry, remoteEnv } from "./git.js";
import { askOrWhy, pText, readChoice, type AskOptions, type Question } from "./decide.js";

export type BehindOutcome =
  /** `p` is the probability the model gave its `do`, or `null` when the host gave none. */
  | { kind: "merged"; head: string; commits: number; p: number | null }
  /** `asked` is true when the decision model was asked, so the note can say so truthfully. */
  | { kind: "wake"; why: string; asked: boolean };

export interface BehindInput {
  cwd: string;
  base: string;
  branch: string;
  cfg: DecisionSettings;
  key: string;
  ask?: AskOptions;
  /** True while the thread does not work. The daemon asks again before it merges. */
  idle?: () => boolean;
  /** Whether the checks passed on the head, as the watch read them. A fact for the model. */
  checksPass?: boolean;
}

const QUESTION: Question = {
  type: "choice",
  instructions: "A pull request branch is behind its base branch, and the merge of the base into the branch is clean. Should a program merge the base into the branch now, with no person or agent looking first? Answer do when the facts show nothing unusual. Answer wake when someone should look first.",
  criteria: {
    do: "Merge the base into the branch now. The facts show nothing unusual.",
    wake: "Wake the author first. Something in the facts needs a look.",
  },
};

const FETCH_MS = 60_000;
const PUSH_MS = 60_000;

export async function attemptBehind(i: BehindInput): Promise<BehindOutcome> {
  const wake = (why: string, asked = false): BehindOutcome => ({ kind: "wake", why, asked });
  const { cwd, base, branch } = i;
  if (!branch || !base) return wake("the branch or the base is not known");
  if (branch === base) return wake("the branch is the base branch");
  if (!/^[\w./-]+$/.test(branch) || !/^[\w./-]+$/.test(base) || branch.startsWith("-") || base.startsWith("-")) return wake("a branch name has a character covey will not pass to git");
  const git = (args: string[], timeout = 15_000, remote = false) => gitTry(cwd, args, timeout, remote ? remoteEnv() : undefined);

  const here = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!here.ok || here.out !== branch) return wake(`the worktree is not on ${branch}`);
  const dirty = await git(["status", "--porcelain"]);
  if (!dirty.ok || dirty.out !== "") return wake("the worktree has changes that are not committed");
  const before = await git(["rev-parse", "HEAD"]);
  if (!before.ok) return wake("git could not read the head");

  const fetched = await git(["fetch", "--no-tags", "--quiet", "origin", base], FETCH_MS, true);
  if (!fetched.ok) return wake(`the fetch failed: ${fetched.err}`);
  const target = `origin/${base}`;
  // A merge that would conflict is the thread's work. `merge-tree` writes no
  // file and no ref, and exits non-zero on a conflict.
  const predicted = await git(["merge-tree", "--write-tree", "HEAD", target]);
  if (!predicted.ok) return wake("the merge would conflict");
  const behindBy = await git(["rev-list", "--count", `HEAD..${target}`]);
  const aheadBy = await git(["rev-list", "--count", `${target}..HEAD`]);
  const touched = await git(["diff", "--name-only", `HEAD...${target}`]);
  const ours = await git(["diff", "--name-only", `${target}...HEAD`]);
  const commits = behindBy.ok ? Number(behindBy.out) : 0;
  if (!(commits > 0)) return wake("the branch is not behind the base");
  const lines = (r: Awaited<ReturnType<typeof git>>) => (r.ok ? r.out.split("\n").filter(Boolean) : []);
  const onBase = lines(touched);
  const onBranch = lines(ours);
  const both = onBranch.filter((f) => onBase.includes(f));

  const read = await askToMerge(i, { commits, ahead: aheadBy.ok ? Number(aheadBy.out) : null, onBase, onBranch, both });
  if ("why" in read) return wake(read.why, true);
  if (read.choice !== "do") return wake(`it answered ${read.choice} (${pText(read.p)})`, true);
  // The answer took time. A turn that started meanwhile owns the worktree.
  if (i.idle && !i.idle()) return wake("a turn started while it answered", true);
  const still = await git(["status", "--porcelain"]);
  if (!still.ok || still.out !== "") return wake("the worktree changed while it answered", true);
  // A commit made meanwhile leaves the worktree clean, but it moves the head.
  // The prediction above and the undo below both name the old head.
  const now = await git(["rev-parse", "HEAD"]);
  if (!now.ok || now.out !== before.out) return wake("the branch moved while it answered", true);

  const merged = await git(["merge", "--no-edit", target], 60_000);
  if (!merged.ok) {
    await git(["merge", "--abort"]);
    return wake(`the merge failed: ${merged.err}`, true);
  }
  // The branch itself, spelled out, and never `HEAD` alone: a bare push could
  // land on whatever upstream the worktree holds.
  const pushed = await git(["push", "origin", `HEAD:refs/heads/${branch}`], PUSH_MS, true);
  if (!pushed.ok) {
    // `--keep` and never `--hard`: an edit made after the check above is the
    // thread's, and `--keep` refuses rather than overwrite it.
    const undone = await git(["reset", "--keep", before.out]);
    const kept = undone.ok ? "" : `; the merge commit stays in the worktree, because an edit there touches the same files`;
    return wake(`the push failed: ${pushed.err}${kept}`, true);
  }
  const head = await git(["rev-parse", "--short", "HEAD"]);
  return { kind: "merged", head: head.ok ? head.out : "", commits, p: read.p };
}

/**
 * Ask the model, and read its answer against the threshold. Every fact in the
 * state is one the daemon checked. The more the model is told, the surer it
 * is: told only the base's files, Jev answered `do` at 0.60 for PR #304.
 */
async function askToMerge(i: BehindInput, f: { commits: number; ahead: number | null; onBase: string[]; onBranch: string[]; both: string[] }): Promise<{ choice: string; p: number | null } | { why: string }> {
  const asked = await askOrWhy(i.cfg, i.key, {
    state: {
      base: i.base, branch: i.branch, mergeIsClean: true,
      commitsBehind: f.commits,
      commitsAhead: f.ahead,
      filesChangedOnBase: f.onBase.slice(0, 50),
      filesChangedOnBranch: f.onBranch.slice(0, 50),
      filesChangedOnBoth: f.both.slice(0, 50),
      ...(i.checksPass !== undefined ? { checksPassOnBranch: i.checksPass } : {}),
      threadIsIdle: true,
      worktreeIsClean: true,
    },
    questions: { action: QUESTION },
  }, i.ask);
  if ("why" in asked) return { why: `it gave no answer: ${asked.why}` };
  const threshold = decisionThreshold(i.cfg);
  const read = readChoice(asked.answers.action, threshold);
  if (!read) return { why: "its answer was not a choice" };
  if (!read.sure) return { why: `it was not sure (${pText(read.p)} for ${read.choice}, below the threshold ${threshold.toFixed(2)})` };
  return read;
}
