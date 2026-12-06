#!/usr/bin/env node
/**
 * merge-base: a sample `handles` command (#313).
 *
 * The event is a `pr.checks` event with the block `behind`: the base branch
 * moved, and the pull request is behind it. This command merges the base into
 * the thread's branch when the merge is clean and the decision model agrees.
 * Covey does the push. The last line of the output is the verdict.
 *
 * The rules this command keeps, each a way it could do harm:
 * - It never pushes. It prints "push": true, and covey pushes the thread's own
 *   branch and nothing else, never the base, never with force.
 * - It never merges a pull request. The merge is a git merge of the base into
 *   the branch, in the worktree.
 * - A conflict is the thread's. A merge that `merge-tree` says is not clean,
 *   and any failure, leaves the worktree as it was and lets the turn go.
 * - The model chooses no command. It answers `do` or `wake`, and the merge is
 *   done only when the answer is `do` and `sure` is true.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const SAFE = /^[\w./-]+$/u;
const say = (verdict) => { process.stdout.write(`${JSON.stringify(verdict)}\n`); process.exit(0); };
/** Not handled: covey sends the turn, and the `turn` line tells the agent why the sample did not merge. */
const wake = (why) => say({ handled: false, turn: `The merge-base sample did not merge the base: ${why}.` });
const git = (args, opts = {}) => {
  const r = spawnSync("git", args, { encoding: "utf8", timeout: opts.timeout ?? 15_000 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim().split("\n")[0] ?? "" };
};
const lines = (r) => (r.ok ? r.out.split("\n").filter(Boolean) : []);

let event;
try { event = JSON.parse(readFileSync(0, "utf8")); } catch { wake("the event on stdin is not JSON"); }
const branch = process.env.COVEY_BRANCH ?? "";
const base = process.env.COVEY_BASE ?? "";
if (!branch || !base) wake("the branch or the base is not known");
if (branch === base) wake("the branch is the base branch");
if (![branch, base].every((n) => SAFE.test(n) && !n.startsWith("-") && !n.includes(".."))) wake("a branch name has a character the sample does not pass to git");

const here = git(["rev-parse", "--abbrev-ref", "HEAD"]);
if (!here.ok || here.out !== branch) wake(`the worktree is not on ${branch}`);
const dirty = git(["status", "--porcelain"]);
if (!dirty.ok || dirty.out !== "") wake("the worktree has changes that are not committed");
const fetched = git(["fetch", "--no-tags", "--quiet", "origin", base], { timeout: 60_000 });
if (!fetched.ok) wake(`the fetch failed: ${fetched.err}`);
const target = `origin/${base}`;
// `merge-tree` writes no file and no ref, and exits non-zero on a conflict.
if (!git(["merge-tree", "--write-tree", "HEAD", target]).ok) wake("the merge would conflict");
const behind = Number(git(["rev-list", "--count", `HEAD..${target}`]).out) || 0;
if (behind <= 0) wake("the branch is not behind the base");
const ahead = Number(git(["rev-list", "--count", `${target}..HEAD`]).out) || 0;
const onBase = lines(git(["diff", "--name-only", `HEAD...${target}`]));
const onBranch = lines(git(["diff", "--name-only", `${target}...HEAD`]));
const both = onBranch.filter((f) => onBase.includes(f));

// Every fact in the state is one this command checked. The more the model is
// told, the surer it is.
const request = {
  state: {
    base, branch, mergeIsClean: true, commitsBehind: behind, commitsAhead: ahead,
    filesChangedOnBase: onBase.slice(0, 50), filesChangedOnBranch: onBranch.slice(0, 50), filesChangedOnBoth: both.slice(0, 50),
    checksPassOnBranch: event?.data?.ci === "passing", worktreeIsClean: true,
  },
  questions: {
    action: {
      type: "choice",
      instructions: "A pull request branch is behind its base branch, and the merge of the base into the branch is clean. Should a program merge the base into the branch now, with no person or agent looking first? Answer do when the facts show nothing unusual. Answer wake when someone should look first.",
      criteria: {
        do: "Merge the base into the branch now. The facts show nothing unusual.",
        wake: "Wake the author first. Something in the facts needs a look.",
      },
    },
  },
};
let report;
try {
  report = JSON.parse(execFileSync(process.env.COVEY_BIN || "covey", ["decide"], { input: JSON.stringify(request), encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] }));
} catch (e) {
  wake(`the decision model gave no answer: ${String(e.stderr || e.message).trim().split("\n")[0]}`);
}
const answer = report?.answers?.action;
const p = typeof answer?.p === "number" ? answer.p.toFixed(2) : "no probability";
if (!answer || answer.type !== "choice") wake("the answer of the decision model is not a choice");
// A merge is an act, so an answer with no probability is not enough.
if (typeof answer.p !== "number") wake("the decision model gave no probability");
if (!answer.sure) wake(`the decision model was not sure (${p} for ${answer.choice}, below the threshold ${report.threshold})`);
if (answer.choice !== "do") wake(`the decision model answered ${answer.choice} (${p})`);

const merged = git(["merge", "--no-edit", target], { timeout: 60_000 });
if (!merged.ok) {
  git(["merge", "--abort"]);
  wake(`the merge failed: ${merged.err}`);
}
const s = behind === 1 ? "" : "s";
say({ handled: true, push: true, note: `The merge-base sample merged ${base} into ${branch} (${behind} commit${s}, the decision model answered do at ${p}). Covey pushes the branch, and no turn goes to the author.` });
