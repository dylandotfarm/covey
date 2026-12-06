/**
 * The second decision of #206: the author pushed, and the reviewer is about to
 * be woken to read the change again.
 *
 * A push that left the diff of the pull request as it was is not a new change
 * to read. The usual one is a merge of the base into the branch: it moves the
 * head and adds no line to the diff. Today the reviewer reads the same code
 * again and spends a round of its own budget on it.
 *
 * Three rules, each a way this could do harm.
 * - **The daemon reads the diff, not the model.** The model is asked only when
 *   the two diffs are equal, byte for byte. A diff that differs in any byte
 *   wakes the reviewer without a question.
 * - **It only reads.** A fetch of two refs and two `git diff` calls. Nothing is
 *   written, merged or pushed.
 * - **Any doubt wakes the reviewer.** An unknown commit (a force push), a
 *   failed fetch and a model that does not answer all send the turn. Only an
 *   outcome that asked the model says so in a note (`asked`): a push that did
 *   change the diff is the ordinary case and needs no note.
 */
import { decisionThreshold, type DecisionSettings } from "@covey/protocol";
import { gitTry, remoteEnv } from "./git.js";
import { askOrWhy, pText, readChoice, type AskOptions, type Question } from "./decide.js";

export type ReviewPassOutcome =
  | { kind: "skip"; files: string[] }
  | { kind: "wake"; why: string; asked: boolean };

export interface ReviewPassInput {
  cwd: string;
  base: string;
  branch: string;
  /** The head the reviewer last read, and the head the author pushed. */
  was: string;
  head: string;
  cfg: DecisionSettings;
  key: string;
  ask?: AskOptions;
}

const QUESTION: Question = {
  type: "choice",
  instructions: "A reviewer is reading a pull request. The author pushed again. A program compared the diff of the pull request before and after the push, and the two diffs are identical. The push changed none of the lines under review. Should the reviewer be woken to read the change again?",
  criteria: {
    skip: "Do not wake the reviewer. The diff under review is the same, so there is nothing new to read.",
    wake: "Wake the reviewer. Something in the facts needs a second read.",
  },
};

const FETCH_MS = 60_000;
const SAFE = /^[\w./-]+$/;

export async function attemptReviewPass(i: ReviewPassInput): Promise<ReviewPassOutcome> {
  const wake = (why: string, asked = false): ReviewPassOutcome => ({ kind: "wake", why, asked });
  const { cwd, base, branch, was, head } = i;
  if (!SAFE.test(base) || !SAFE.test(branch) || base.startsWith("-") || branch.startsWith("-")) return wake("a branch name has a character covey will not pass to git");
  if (!/^[0-9a-f]{7,64}$/i.test(was) || !/^[0-9a-f]{7,64}$/i.test(head)) return wake("a commit id is not one covey can read");
  const git = (args: string[], timeout = 15_000, remote = false) => gitTry(cwd, args, timeout, remote ? remoteEnv() : undefined);

  const fetched = await git(["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], FETCH_MS, true);
  if (!fetched.ok) return wake(`the fetch failed: ${fetched.err}`);
  for (const sha of [was, head]) {
    if (!(await git(["cat-file", "-e", `${sha}^{commit}`])).ok) return wake("a commit of the push is not in the repository, so the branch was rewritten");
  }
  // The diff of the pull request at each head, against the base as it is now.
  // The three-dot form takes the merge base of that head, so a merge of the
  // base into the branch moves the head and not the diff.
  const target = `origin/${base}`;
  const diffs = await Promise.all([was, head].map((sha) => git(["diff", "--no-ext-diff", "--no-color", `${target}...${sha}`], 30_000)));
  if (!diffs[0]!.ok || !diffs[1]!.ok) return wake("git could not read the diff");
  if (diffs[0]!.out !== diffs[1]!.out) return wake("the diff of the pull request changed");

  const pushed = await git(["diff", "--name-only", `${was}`, `${head}`]);
  const files = pushed.ok ? pushed.out.split("\n").filter(Boolean) : [];
  const count = await git(["rev-list", "--count", `${was}..${head}`]);
  const asked = await askOrWhy(i.cfg, i.key, {
    state: { base, branch, diffIdenticalBeforeAndAfter: true, commitsPushed: count.ok ? Number(count.out) : null, filesTheCommitsTouched: files.slice(0, 50) },
    questions: { action: QUESTION },
  }, i.ask);
  if ("why" in asked) return wake(`it gave no answer: ${asked.why}`, true);
  const threshold = decisionThreshold(i.cfg);
  const read = readChoice(asked.answers.action, threshold);
  if (!read) return wake("its answer was not a choice", true);
  if (!read.sure) return wake(`it was not sure (${pText(read.p)} for ${read.choice}, below the threshold ${threshold.toFixed(2)})`, true);
  if (read.choice !== "skip") return wake(`it asked for a read (${pText(read.p)})`, true);
  return { kind: "skip", files };
}
