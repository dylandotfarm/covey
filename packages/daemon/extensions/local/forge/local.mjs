// The local forge preset: every verb of covey's forge, answered by `git` alone.
//
//   node forge/local.mjs <verb>      the input is JSON on stdin, the answer is JSON on stdout
//
// There is no forge, no network call and no token. A failure is a non-zero
// exit, and the first line of stderr is the reason covey shows. "None" is the
// answer `null` with exit 0.
//
// What a word means here:
//   pull request   a record of a branch and a base branch, kept in the common
//                  git directory of the repository. Its number counts up from 1.
//   comment, review  a line of the same record.
//   checks         none. Git runs no test, so this preset reports no check and
//                  covey says so. A project merges on no checks only when its
//                  setting "no checks counts as ready" is on.
//   mergeable      the answer of `git merge-tree --write-tree`.
//   merge          a real `git merge`, made in a temporary worktree and then
//                  pushed to the base branch of the remote (or set on the local
//                  base branch when there is no remote).
//   issue          there are none. `runIssue` and `upload` are not given.
//
// The record is shared by every worktree of the repository, so the thread that
// writes a change and the thread that reviews it read the same pull request.
// This file holds no decision. Covey decides news, review, readiness and
// signatures; this only reads and acts.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const CALL_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

// ---- git ----------------------------------------------------------------------

/** Run `git`. A failure becomes an Error that says what git said. */
async function git(args, { cwd = process.cwd(), input, allowFail = false } = {}) {
  try {
    const child = exec("git", args, { cwd, timeout: CALL_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    if (input !== undefined) { child.child.stdin.end(input); }
    return (await child).stdout;
  } catch (e) {
    if (allowFail) return null;
    if (e?.code === "ENOENT") throw new Error("git is not installed on this machine");
    const text = String(e?.stderr || e?.stdout || e?.message || e).trim();
    const lines = text.split("\n").filter(Boolean);
    throw new Error((lines.find((l) => /^(remote: )?(error|fatal|hint):? /i.test(l) || /rejected/.test(l)) ?? lines[0] ?? `git ${args[0]} failed`).replace(/^remote: /, ""));
  }
}

const gitOrNull = async (args, opts) => {
  const out = await git(args, { ...opts, allowFail: true });
  return out === null ? null : out.trim();
};

/** The git directory that every worktree of this repository shares. */
async function commonDir() {
  return (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
}

async function hasRemote() {
  return (await gitOrNull(["remote", "get-url", "origin"])) !== null;
}

/** The ref that holds the base branch: the remote's when there is a remote. */
async function baseRef(base) {
  return (await hasRemote()) ? `refs/remotes/origin/${base}` : `refs/heads/${base}`;
}

/** Fetch the remote. One fetch serves every read of a command, and a merge asks for a fresh one. */
let fetched = null;
async function fetchRemote({ fresh = false } = {}) {
  if (!(await hasRemote())) return;
  if (fresh || !fetched) fetched = git(["fetch", "--quiet", "origin"]);
  await fetched;
}

/**
 * The commit a pull request's branch points at: what was pushed to the remote,
 * as on a forge. The local branch is the author's checkout, and a commit there
 * that was never pushed is one the reviewer never read, so it is read only
 * when the repository has no remote.
 */
async function branchOid(branch) {
  const refs = (await hasRemote()) ? [`refs/remotes/origin/${branch}`] : [`refs/heads/${branch}`];
  for (const ref of refs) {
    const oid = await gitOrNull(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (oid) return oid;
  }
  return null;
}

// ---- the record ---------------------------------------------------------------

/** The process that holds a lock, or null when the lock names none yet. */
function lockOwner(lock) {
  try {
    const pid = Number(readFileSync(join(lock, "pid"), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

/** True when no process has this pid. A process of another user still counts as alive. */
function gone(pid) {
  try { process.kill(pid, 0); return false; } catch (e) { return e?.code === "ESRCH"; }
}

/** A lock that names no process is stale only once it is older than the moment between `mkdir` and the write of its pid. */
const UNNAMED_LOCK_MS = 2_000;

/** True when the lock is stale: its process is gone, or it never named one and is old. */
function stale(lock) {
  const owner = lockOwner(lock);
  if (owner !== null) return gone(owner);
  try { return Date.now() - statSync(lock).mtimeMs > UNNAMED_LOCK_MS; } catch { return false; }
}

/**
 * Remove a stale lock, and say whether the caller may try again. The lock is
 * first renamed to a name of this process alone, so two waiters can never
 * both remove it: the second rename fails. The lock is judged again under
 * the new name. When another command took it between the test and the
 * rename, it is put back. If a third command took the lock in that moment as
 * well, the put-back fails and two commands hold the record; that needs three
 * commands inside a few microseconds, after one was killed.
 */
function breakStale(lock) {
  if (!stale(lock)) return false;
  const grave = `${lock}.stale-${process.pid}-${Date.now()}`;
  try { renameSync(lock, grave); } catch { return true; }
  if (stale(grave)) { rmSync(grave, { recursive: true, force: true }); return true; }
  try { renameSync(grave, lock); } catch { /* see above */ }
  return false;
}

/**
 * A lock that a second command waits for, so two threads never lose a write.
 * The lock names the process that holds it. The runner kills a command at its
 * time limit, and a killed command runs no `finally`, so a lock whose process
 * is gone is removed: without that, every later write fails until a person
 * removes it.
 */
async function withState(change) {
  const dir = join(await commonDir(), "covey-local");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "lock");
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { mkdirSync(lock); writeFileSync(join(lock, "pid"), String(process.pid)); break; } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      if (breakStale(lock)) continue;
      if (Date.now() > until) throw new Error(`another command holds ${lock}; remove it if no covey command runs`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    const file = join(dir, "state.json");
    const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { next: 1, pulls: [] };
    const result = await change(state);
    const tmp = `${file}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, file);
    return result;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Read the record, and change nothing. */
async function readState() {
  const file = join(await commonDir(), "covey-local", "state.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { next: 1, pulls: [] };
}

const urlOf = (n) => `local://pull/${n}`;
const now = () => new Date().toISOString();

/** The person git acts as, or "local". */
async function who() {
  return (await gitOrNull(["config", "user.name"])) || "local";
}

/** The pull request of a branch: the open one, else the newest. */
function forBranch(state, branch) {
  const mine = state.pulls.filter((p) => p.head === branch);
  return mine.find((p) => p.state === "OPEN") ?? mine.at(-1) ?? null;
}

const byNumber = (state, n) => state.pulls.find((p) => p.number === n) ?? null;

// ---- the facts of a pull request ----------------------------------------------

/** Whether `git` can merge `head` into `base`: MERGEABLE, CONFLICTING or UNKNOWN. */
async function mergeability(baseOid, headOid) {
  if (!baseOid || !headOid) return "UNKNOWN";
  try {
    await exec("git", ["merge-tree", "--write-tree", "--no-messages", baseOid, headOid], { timeout: CALL_TIMEOUT_MS });
    return "MERGEABLE";
  } catch (e) {
    return e?.code === 1 ? "CONFLICTING" : "UNKNOWN";
  }
}

/** The changed files and line counts of `head` against its merge base. */
async function diffStat(baseOid, headOid) {
  if (!baseOid || !headOid) return { additions: 0, deletions: 0, files: [] };
  const out = await gitOrNull(["diff", "--numstat", `${baseOid}...${headOid}`]);
  let additions = 0, deletions = 0;
  const files = [];
  for (const line of (out ?? "").split("\n").filter(Boolean)) {
    const [a, d, ...path] = line.split("\t");
    additions += Number(a) || 0; deletions += Number(d) || 0; files.push(path.join("\t"));
  }
  return { additions, deletions, files };
}

/** What the reviews say. The newest review that approves or asks for changes decides. */
function decision(p) {
  const last = [...p.reviews].reverse().find((r) => r.state === "APPROVED" || r.state === "CHANGES_REQUESTED");
  return last?.state ?? "";
}

/** Everything git knows about one record, as the verbs of covey ask for it. */
async function describe(p) {
  const open = p.state === "OPEN";
  // The base and the branch move under a pull request, as they do on a forge.
  if (!p.mergedHead) await fetchRemote();
  let headOid = p.mergedHead ?? (await branchOid(p.head)), baseOid = null, mergeable = "UNKNOWN", stat = p.stat ?? { additions: 0, deletions: 0, files: [] };
  let status = "UNKNOWN";
  if (open) {
    baseOid = await gitOrNull(["rev-parse", "--verify", "--quiet", `${await baseRef(p.base)}^{commit}`]);
    mergeable = await mergeability(baseOid, headOid);
    stat = await diffStat(baseOid, headOid);
    if (mergeable === "CONFLICTING") status = "DIRTY";
    else if (mergeable === "MERGEABLE") {
      // The base holds a commit that the branch does not: GitHub's word is BEHIND.
      const behind = headOid && baseOid ? (await git(["merge-base", "--is-ancestor", baseOid, headOid], { allowFail: true })) === null : false;
      status = behind ? "BEHIND" : "CLEAN";
    }
  }
  if (!headOid) headOid = "0".repeat(40);
  const author = p.author ?? null;
  return {
    p, headOid, mergeable, status, stat,
    facts: {
      number: p.number, url: urlOf(p.number), title: p.title, author, headRefName: p.head, baseRefName: p.base, headRefOid: headOid,
      state: p.state, isDraft: !!p.draft, mergeable, mergeStateStatus: status, reviewDecision: decision(p),
      additions: stat.additions, deletions: stat.deletions, files: stat.files,
      // Git runs no test. An invented check would say "the checks passed" about a change nothing tested.
      checks: [],
      reviews: p.reviews.map((r) => ({ id: String(r.id), author: r.author, state: r.state, body: r.body, submittedAt: r.at, url: `${urlOf(p.number)}#review-${r.id}` })),
      comments: p.comments.map((c) => ({ id: String(c.id), author: c.author, body: c.body, createdAt: c.at, url: `${urlOf(p.number)}#comment-${c.id}`, path: null, line: null })),
    },
  };
}

// ---- the verbs ----------------------------------------------------------------

const need = (cond, what) => { if (!cond) throw new Error(`the input has no valid ${what}`); };
const num = (i) => { need(Number.isInteger(i.number), "number"); return i.number; };
const str = (i, k) => { need(typeof i[k] === "string" && i[k] !== "", k); return i[k]; };

const noIssues = () => { throw new Error("this forge has no issues: it is git alone"); };

export const reads = {
  async pullRequest(i) {
    const p = forBranch(await readState(), str(i, "branch"));
    return p ? (await describe(p)).facts : null;
  },
  async pullRequestByNumber(i) {
    const p = byNumber(await readState(), num(i));
    return p ? (await describe(p)).facts : null;
  },
  // A line comment needs a file and a line. The `comment` verb carries neither, so there are none.
  async reviewComments(i) { num(i); return []; },
  async issue(i) { num(i); return null; },
  async runPullRequest(i) {
    const p = forBranch(await readState(), str(i, "branch"));
    return p ? { number: p.number, title: p.title, url: urlOf(p.number), state: p.state, isDraft: !!p.draft, headRefName: p.head } : null;
  },
  async baseHead(i) {
    await fetchRemote();
    const oid = await gitOrNull(["rev-parse", "--verify", "--quiet", `${await baseRef(str(i, "base"))}^{commit}`]);
    if (!oid) return null;
    const committedAt = await git(["show", "-s", "--format=%cI", oid]);
    return { oid, committedAt: committedAt.trim() };
  },
  // There is no repository id and no plan: both serve the upload, which this preset does not give.
  async repository() { return { id: 0, plan: "unknown" }; },
  async viewer() { return (await gitOrNull(["config", "user.name"])) || null; },
  async itemKind(i) { return byNumber(await readState(), num(i)) ? "pull" : null; },
  async issueItem(i) { num(i); return null; },
  async pullRequestItem(i) {
    const p = byNumber(await readState(), num(i));
    if (!p) return null;
    const { facts } = await describe(p);
    return {
      kind: "pull", number: p.number, title: p.title, url: facts.url, author: facts.author, body: p.body, createdAt: p.createdAt, closedAt: p.closedAt ?? null,
      labels: [], comments: facts.comments.map(({ author, body, createdAt, url }) => ({ author, body, createdAt, url })),
      state: p.state, isDraft: facts.isDraft, headRefName: p.head, baseRefName: p.base, mergeable: facts.mergeable,
      reviewDecision: facts.reviewDecision, additions: facts.additions, deletions: facts.deletions, files: facts.files, checks: facts.checks,
      reviews: facts.reviews.map(({ author, state, body, submittedAt, url }) => ({ author, state, body, submittedAt, url })),
      mergedAt: p.mergedAt ?? null,
    };
  },
};

// ---- the writes. Nothing above this line can change a repository or the record. -

/** Merge `head` into `base` in a worktree of its own, then publish the base. */
async function mergeBranch(p, method) {
  await fetchRemote({ fresh: true });
  const remote = await hasRemote();
  const baseName = `refs/heads/${p.base}`;
  const tip = await gitOrNull(["rev-parse", "--verify", "--quiet", `${await baseRef(p.base)}^{commit}`]);
  const head = await branchOid(p.head);
  if (!tip) throw new Error(`the base branch ${p.base} does not exist`);
  if (!head) throw new Error(`the branch ${p.head} does not exist`);
  if ((await mergeability(tip, head)) === "CONFLICTING") throw new Error(`${p.head} conflicts with ${p.base}; merge ${p.base} into ${p.head} first`);
  const dir = join(tmpdir(), `covey-local-merge-${process.pid}-${Date.now()}`);
  await git(["worktree", "add", "--quiet", "--detach", dir, tip]);
  try {
    // A merge commit needs an author. A machine with no git identity still merges, as "covey".
    const name = (await gitOrNull(["config", "user.name"])) || "covey";
    const email = (await gitOrNull(["config", "user.email"])) || "covey@localhost";
    const run = (args, opts = {}) => git(["-c", `user.name=${name}`, "-c", `user.email=${email}`, ...args], { cwd: dir, ...opts });
    const message = `Merge pull request #${p.number} from ${p.head}\n\n${p.title}`;
    if (method === "rebase") {
      await run(["checkout", "--quiet", "--detach", head]);
      await run(["rebase", "--quiet", tip]);
    } else if (method === "squash") {
      await run(["merge", "--squash", "--quiet", head]);
      await run(["commit", "--quiet", "-m", `${p.title} (#${p.number})`]);
    } else {
      await run(["merge", "--no-ff", "--quiet", "-m", message, head]);
    }
    const result = (await run(["rev-parse", "HEAD"])).trim();
    if (method === "rebase") {
      // A rebase leaves the commits of the branch on top of the base: that is a fast-forward of the base.
      await run(["merge-base", "--is-ancestor", tip, result]);
    }
    if (remote) {
      // `updateInstead` lets a remote that has the base branch checked out, and clean, take the push.
      await run(["push", "--quiet", "--receive-pack=git -c receive.denyCurrentBranch=updateInstead receive-pack", "origin", `${result}:${baseName}`]);
      await git(["fetch", "--quiet", "origin"]);
    } else {
      await git(["update-ref", baseName, result, tip]);
    }
    return result;
  } catch (e) {
    await git(["merge", "--abort"], { cwd: dir, allowFail: true });
    throw e;
  } finally {
    await git(["worktree", "remove", "--force", dir], { allowFail: true });
  }
}

const pull = (state, n) => {
  const p = byNumber(state, n);
  if (!p) throw new Error(`no pull request #${n}`);
  return p;
};

export const writes = {
  async merge(i) {
    need(["merge", "squash", "rebase"].includes(i.method), "method");
    return withState(async (state) => {
      const p = pull(state, num(i));
      if (p.state !== "OPEN") throw new Error(`pull request #${p.number} is ${p.state.toLowerCase()}, not open`);
      const { stat, headOid } = await describe(p);
      const oid = await mergeBranch(p, i.method);
      Object.assign(p, { state: "MERGED", mergedAt: now(), closedAt: now(), mergedHead: headOid, mergeCommit: oid, stat });
      return {};
    });
  },
  async createPullRequest(i) {
    const branch = str(i, "branch"), base = str(i, "base"), author = await who();
    await fetchRemote();
    const head = await branchOid(branch);
    if (!head) throw new Error((await hasRemote()) ? `the branch ${branch} is not on the remote; push it first` : `the branch ${branch} does not exist`);
    // A forge refuses a pull request with no commit to merge, and so does this preset.
    const tip = await gitOrNull(["rev-parse", "--verify", "--quiet", `${await baseRef(base)}^{commit}`]);
    if (!tip) throw new Error(`the base branch ${base} does not exist`);
    const ahead = Number((await git(["rev-list", "--count", `${tip}..${head}`])).trim());
    if (!(ahead > 0)) throw new Error(`the branch ${branch} has no commit that ${base} lacks; commit the change first`);
    return withState((state) => {
      if (state.pulls.some((p) => p.head === branch && p.state === "OPEN")) throw new Error(`a pull request for ${branch} is already open`);
      const number = state.next++;
      state.pulls.push({
        number, head: branch, base, title: str(i, "title"), body: typeof i.body === "string" ? i.body : "", draft: !!i.draft, state: "OPEN", author,
        createdAt: now(), closedAt: null, mergedAt: null, comments: [], reviews: [], nextId: 1,
      });
      return { number, url: urlOf(number) };
    });
  },
  // There is no place on a laptop's git that serves a picture to a page. `upload` is not given.
  async comment(i) {
    need(i.kind === "pull" || i.kind === "issue", "kind");
    if (i.kind === "issue") noIssues();
    const author = await who();
    return withState((state) => {
      const p = pull(state, num(i));
      const id = p.nextId++;
      p.comments.push({ id, author, body: str(i, "body"), at: now() });
      return { url: `${urlOf(p.number)}#comment-${id}` };
    });
  },
  async review(i) {
    const stateOf = { approve: "APPROVED", request_changes: "CHANGES_REQUESTED", comment: "COMMENTED" }[i.event];
    need(stateOf, "event");
    const author = await who();
    return withState((state) => {
      const p = pull(state, num(i));
      p.reviews.push({ id: p.nextId++, author, state: stateOf, body: typeof i.body === "string" ? i.body : "", at: now() });
      return {};
    });
  },
  async close(i) { return setState(i, "CLOSED"); },
  async reopen(i) { return setState(i, "OPEN"); },
};

async function setState(i, to) {
  need(i.kind === "pull" || i.kind === "issue", "kind");
  if (i.kind === "issue") noIssues();
  return withState((state) => {
    const p = pull(state, num(i));
    if (p.state === "MERGED") throw new Error(`pull request #${p.number} is merged`);
    p.state = to;
    p.closedAt = to === "CLOSED" ? now() : null;
    return {};
  });
}

// ---- the command --------------------------------------------------------------

async function main() {
  const verb = process.argv[2];
  const handler = reads[verb] ?? writes[verb];
  if (!handler) throw new Error(`this preset has no verb ${verb}`);
  const stdin = readFileSync(0, "utf8");
  const input = stdin.trim() ? JSON.parse(stdin) : {};
  process.stdout.write(JSON.stringify(await handler(input)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { process.stderr.write(`${e?.message ?? e}\n`); process.exit(1); });
}
