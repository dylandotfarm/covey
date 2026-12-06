#!/usr/bin/env node
/**
 * review-pass: a sample `handles` command (#313).
 *
 * The event is a `pr.pushed` event for a reviewer: the author pushed, and covey
 * is about to wake the reviewer to read the change again. A push that left the
 * diff of the pull request as it was is not a new change to read. The usual
 * one is a merge of the base into the branch.
 *
 * The rules this command keeps, each a way it could do harm:
 * - The command reads the diff, not the model. The model is asked only when
 *   the two diffs are equal, byte for byte.
 * - It only reads. A fetch and two `git diff` calls. It writes, merges and
 *   pushes nothing, and it never prints "push": true.
 * - Any doubt wakes the reviewer: a rewritten branch, a failed fetch, and a
 *   model that is not sure all send the turn.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const SAFE = /^[\w./-]+$/u;
const SHA = /^[0-9a-f]{7,64}$/iu;
const say = (verdict) => { process.stdout.write(`${JSON.stringify(verdict)}\n`); process.exit(0); };
/** Not handled. `asked` is true when the model was asked, so only then is the reason worth a line for the reviewer. */
const wake = (why, asked = false) => say(asked ? { handled: false, turn: `The review-pass sample woke you: ${why}.` } : { handled: false });
const git = (args, opts = {}) => {
  const r = spawnSync("git", args, { encoding: "utf8", timeout: opts.timeout ?? 15_000, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? "", err: (r.stderr ?? "").trim().split("\n")[0] ?? "" };
};

let event;
try { event = JSON.parse(readFileSync(0, "utf8")); } catch { wake("the event on stdin is not JSON"); }
const branch = process.env.COVEY_BRANCH ?? "";
const base = process.env.COVEY_BASE ?? "";
const was = String(event?.data?.was ?? "");
const head = String(event?.data?.head ?? "");
if (![branch, base].every((n) => n && SAFE.test(n) && !n.startsWith("-") && !n.includes(".."))) wake("a branch name is not known, or has a character the sample does not pass to git");
if (!SHA.test(was) || !SHA.test(head)) wake("a commit id of the push is not one the sample can read");

const fetched = git(["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeout: 60_000 });
if (!fetched.ok) wake(`the fetch failed: ${fetched.err}`);
for (const sha of [was, head]) {
  if (!git(["cat-file", "-e", `${sha}^{commit}`]).ok) wake("a commit of the push is not in the repository, so the branch was rewritten");
}
// The diff of the pull request at each head, against the base as it is now.
// The three-dot form takes the merge base of that head, so a merge of the
// base into the branch moves the head and not the diff.
const target = `origin/${base}`;
const [a, b] = [was, head].map((sha) => git(["diff", "--no-ext-diff", "--no-color", `${target}...${sha}`], { timeout: 30_000 }));
if (!a.ok || !b.ok) wake("git could not read the diff");
if (a.out !== b.out) wake("the diff of the pull request changed");

const files = git(["diff", "--name-only", was, head]).out.split("\n").filter(Boolean);
const commits = Number(git(["rev-list", "--count", `${was}..${head}`]).out.trim()) || null;
const request = {
  state: { base, branch, diffIdenticalBeforeAndAfter: true, commitsPushed: commits, filesTheCommitsTouched: files.slice(0, 50) },
  questions: {
    action: {
      type: "choice",
      instructions: "A reviewer is reading a pull request. The author pushed again. A program compared the diff of the pull request before and after the push, and the two diffs are identical. The push changed none of the lines under review. Should the reviewer be woken to read the change again?",
      criteria: {
        skip: "Do not wake the reviewer. The diff under review is the same, so there is nothing new to read.",
        wake: "Wake the reviewer. Something in the facts needs a second read.",
      },
    },
  },
};
let report;
try {
  report = JSON.parse(execFileSync(process.env.COVEY_BIN || "covey", ["decide"], { input: JSON.stringify(request), encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] }));
} catch (e) {
  wake(`the decision model gave no answer: ${String(e.stderr || e.message).trim().split("\n")[0]}`, true);
}
const answer = report?.answers?.action;
const p = typeof answer?.p === "number" ? answer.p.toFixed(2) : "no probability";
if (!answer || answer.type !== "choice") wake("the answer of the decision model is not a choice", true);
if (!answer.sure) wake(`the decision model was not sure (${p} for ${answer.choice}, below the threshold ${report.threshold})`, true);
if (answer.choice !== "skip") wake(`the decision model asked for a read (${p})`, true);
say({ handled: true, note: `The review-pass sample did not wake the reviewer: the push left the diff of the pull request as it was (the decision model answered skip at ${p}).` });
