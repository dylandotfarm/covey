// The GitHub forge preset: one command for every verb of covey's forge.
//
//   node forge/github.mjs <verb>      the input is JSON on stdin, the answer is JSON on stdout
//
// A failure is a non-zero exit, and the first line of stderr is the reason
// covey shows. "None" is the answer `null` with exit 0: a pull request that
// does not exist is an ordinary fact, and a `gh` that is logged out is not.
// This file is the GitHub preset and the pattern for another one: it holds no
// decision. Covey decides news, review, readiness and signatures; this only
// reads and acts. The command runs in the checkout, with no `--repo`, so the
// remote of the checkout is the repository, as it is for the agent there.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const run = promisify(execFile);
const CALL_TIMEOUT_MS = 30_000;

/** Where the web form sends a user attachment. Not in the REST or GraphQL docs; verified 2026-09-21. */
export const UPLOAD_URL = "https://uploads.github.com/user-attachments/assets";

// ---- the read-only guard ----------------------------------------------------

const READ_ONLY_GH = new Set(["pr view", "pr list", "pr diff", "pr checks", "issue view", "issue list", "run view", "run list", "repo view", "repo list", "config get", "api"]);

/** Refuse any `gh` call that can change state. Every read goes through here first. */
export function assertReadOnly(args) {
  const words = args.filter((a) => !a.startsWith("-"));
  const command = words[0] ?? "";
  const key = READ_ONLY_GH.has(command) ? command : `${command} ${words[1] ?? ""}`;
  if (!READ_ONLY_GH.has(key)) throw new Error(`gh ${key.trim()} is not a read-only command; the read path refuses it`);
  if (command !== "api") return;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const method = a === "-X" || a === "--method" ? args[i + 1] : a.startsWith("--method=") ? a.slice("--method=".length) : null;
    if (method !== null && String(method).toUpperCase() !== "GET") throw new Error(`gh api --method ${String(method).toUpperCase()} writes; the read path refuses it`);
    if (["-f", "-F", "--field", "--raw-field", "--input"].includes(a)) throw new Error(`gh api ${a} sends a body, which writes; the read path refuses it`);
  }
}

/** What went wrong with a `gh` call, in words a person can act on. */
export function ghError(e) {
  if (e?.code === "ENOENT") return "gh is not installed on this machine";
  const text = String(e?.stderr ?? e?.message ?? e).trim();
  if (/auth login|not logged in|authentication/i.test(text)) return "gh is not logged in on this machine: run `gh auth login` there";
  return text.split("\n").find(Boolean) ?? "gh failed";
}

const NOT_FOUND = /no pull requests found|could not resolve to|not found|HTTP 404/i;
// GitHub's answer for a repository the token cannot see. That is a failure of
// access, and "none" would read as "no pull request" to the watch.
const NO_REPOSITORY = /could not resolve to a repository/i;

async function gh(args) {
  assertReadOnly(args);
  return ghWrite(args);
}

async function ghWrite(args) {
  try {
    return (await run("gh", args, { timeout: CALL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (e) {
    const err = new Error(ghError(e));
    const said = String(e?.stderr ?? e?.message ?? "");
    err.notFound = NOT_FOUND.test(said) && !NO_REPOSITORY.test(said);
    throw err;
  }
}

/** A read that finds nothing is `null`. Any other failure goes on. */
async function orNull(f) {
  try { return await f(); } catch (e) { if (e.notFound) return null; throw e; }
}

// ---- the shapes -------------------------------------------------------------

const PR_FIELDS = "number,url,title,author,headRefName,baseRefName,headRefOid,state,isDraft,mergeable,mergeStateStatus,reviewDecision,additions,deletions,files,statusCheckRollup,reviews,comments";
const ISSUE_FIELDS = "number,title,body,state,author,url,createdAt,closedAt,labels,comments";
const PR_ITEM_FIELDS = "number,title,body,state,isDraft,author,url,createdAt,closedAt,mergedAt,headRefName,baseRefName,mergeable,reviewDecision,additions,deletions,files,statusCheckRollup,reviews,comments,labels";
const LINE_COMMENTS_JQ = "[.[] | {id: (.id | tostring), author: (.user.login // \"\"), body: (.body // \"\"), createdAt: .created_at, url: .html_url, path: .path, line: (.line // .original_line)}]";

const login = (u) => (u?.login ? String(u.login) : null);

export function parsePullRequest(j) {
  return {
    number: j.number, url: String(j.url ?? ""), title: String(j.title ?? ""), author: login(j.author),
    headRefName: j.headRefName, baseRefName: j.baseRefName, headRefOid: j.headRefOid, state: j.state, isDraft: !!j.isDraft,
    mergeable: j.mergeable || "UNKNOWN", mergeStateStatus: j.mergeStateStatus || "UNKNOWN", reviewDecision: String(j.reviewDecision ?? ""),
    additions: j.additions ?? 0, deletions: j.deletions ?? 0, files: (j.files ?? []).map((f) => f.path), checks: j.statusCheckRollup ?? [],
    reviews: (j.reviews ?? []).map((r) => ({ id: String(r.id ?? ""), author: String(r.author?.login ?? ""), state: String(r.state ?? ""), body: String(r.body ?? ""), submittedAt: r.submittedAt ?? null, url: r.url ?? null })),
    comments: (j.comments ?? []).map((c) => ({ id: String(c.id ?? ""), author: String(c.author?.login ?? ""), body: String(c.body ?? ""), createdAt: c.createdAt ?? null, url: c.url ?? null, path: null, line: null })),
  };
}

function itemBase(j) {
  return {
    number: Number(j.number), title: String(j.title ?? ""), url: String(j.url ?? ""), author: login(j.author), body: String(j.body ?? ""),
    createdAt: j.createdAt ?? null, closedAt: j.closedAt ?? null,
    labels: (j.labels ?? []).map((l) => String(l?.name ?? l ?? "")).filter(Boolean),
    comments: (j.comments ?? []).map((c) => ({ author: String(c.author?.login ?? ""), body: String(c.body ?? ""), createdAt: c.createdAt ?? null, url: c.url ?? null })),
  };
}

export function parseIssueItem(j) {
  return { kind: "issue", ...itemBase(j), state: String(j.state ?? "").toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN" };
}

export function parsePullRequestItem(j) {
  const state = String(j.state ?? "").toUpperCase();
  return {
    kind: "pull", ...itemBase(j), state: state === "MERGED" ? "MERGED" : state === "CLOSED" ? "CLOSED" : "OPEN", isDraft: !!j.isDraft,
    headRefName: String(j.headRefName ?? ""), baseRefName: String(j.baseRefName ?? ""), mergeable: String(j.mergeable ?? "UNKNOWN"),
    reviewDecision: String(j.reviewDecision ?? ""), additions: Number(j.additions ?? 0), deletions: Number(j.deletions ?? 0),
    files: (j.files ?? []).map((f) => f.path), checks: j.statusCheckRollup ?? [],
    reviews: (j.reviews ?? []).map((r) => ({ author: String(r.author?.login ?? ""), state: String(r.state ?? ""), body: String(r.body ?? ""), submittedAt: r.submittedAt ?? null, url: r.url ?? null })),
    mergedAt: j.mergedAt ?? null,
  };
}

export function parseRunIssue(j) {
  return {
    number: Number(j.number), title: String(j.title ?? ""), url: String(j.url ?? ""), state: String(j.state ?? ""),
    labels: Array.isArray(j.labels) ? j.labels.map((l) => String(typeof l === "string" ? l : l?.name ?? l)) : [],
  };
}

/** The first pull request `gh pr list --json` printed, or null. Identity and state only. */
export function parseRunPullRequest(list, branch) {
  const pr = Array.isArray(list) ? list[0] : null;
  if (!pr) return null;
  return { number: Number(pr.number), title: String(pr.title ?? ""), url: String(pr.url ?? ""), state: String(pr.state ?? ""), isDraft: !!pr.isDraft, headRefName: String(pr.headRefName ?? branch) };
}

/** The URL `gh pr create` prints, and the number in it. */
export function parsePullRequestUrl(stdout) {
  for (const line of stdout.split("\n").reverse()) {
    const m = line.trim().match(/^(https?:\/\/\S+\/pull\/(\d+))\/?$/);
    if (m) return { number: Number(m[2]), url: m[1] };
  }
  return null;
}

/** The one request the upload makes, exactly as the web form makes it. */
export function uploadRequest(file, repositoryId, token) {
  const q = new URLSearchParams({ name: file.name, content_type: file.contentType, repository_id: String(repositoryId) });
  return { url: `${UPLOAD_URL}?${q}`, init: { method: "POST", headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": file.contentType }, body: file.bytes } };
}

/** The URL in the attachment route's answer, or null when it is not the JSON it gives on 201. */
export function parseUploadAnswer(text) {
  try {
    const j = JSON.parse(text);
    return typeof j.url === "string" && /^https:\/\/github\.com\/user-attachments\/assets\//.test(j.url) ? j.url : null;
  } catch { return null; }
}

// ---- the plan of the owner, for the cap on a video --------------------------

async function ownerPlan(owner, type) {
  try {
    const path = type === "Organization" ? `orgs/${owner}` : "user";
    const j = JSON.parse(await gh(["api", path, "--jq", "{login: .login, plan: .plan.name}"]));
    if (type !== "Organization" && j.login !== owner) return "unknown";
    if (!j.plan) return "unknown";
    return j.plan === "free" ? "free" : "paid";
  } catch { return "unknown"; }
}

// ---- the verbs ---------------------------------------------------------------

const need = (cond, what) => { if (!cond) throw new Error(`the input has no valid ${what}`); };
const num = (i) => { need(Number.isInteger(i.number), "number"); return String(i.number); };
const str = (i, k) => { need(typeof i[k] === "string", k); return i[k]; };

const viewPr = (ref) => orNull(async () => parsePullRequest(JSON.parse(await gh(["pr", "view", ref, "--json", PR_FIELDS]))));

export const reads = {
  pullRequest: (i) => viewPr(str(i, "branch")),
  pullRequestByNumber: (i) => viewPr(num(i)),
  async reviewComments(i) {
    const out = await gh(["api", `repos/{owner}/{repo}/pulls/${num(i)}/comments`, "--paginate", "--jq", LINE_COMMENTS_JQ]);
    // `--paginate` prints one array per page; the pages are concatenated.
    return out.split("\n").filter((l) => l.trim()).flatMap((page) => JSON.parse(page)).map((c) => ({ ...c, line: typeof c.line === "number" ? c.line : null }));
  },
  issue: (i) => orNull(async () => {
    const j = JSON.parse(await gh(["issue", "view", num(i), "--json", "number,title,url,state"]));
    return { number: Number(j.number), title: String(j.title ?? ""), url: String(j.url ?? ""), state: String(j.state ?? "") };
  }),
  async runIssue(i) { return parseRunIssue(JSON.parse(await gh(["issue", "view", num(i), "--json", "number,title,url,state,labels"]))); },
  async runPullRequest(i) {
    const out = await gh(["pr", "list", "--head", str(i, "branch"), "--state", "all", "--limit", "1", "--json", "number,title,url,state,isDraft,headRefName"]);
    return parseRunPullRequest(JSON.parse(out), i.branch);
  },
  baseHead: (i) => orNull(async () => {
    const j = JSON.parse(await gh(["api", `repos/{owner}/{repo}/commits/${str(i, "base")}`, "--jq", "{oid:.sha,committedAt:.commit.committer.date}"]));
    return j.oid && j.committedAt ? { oid: j.oid, committedAt: j.committedAt } : null;
  }),
  async repository() {
    const j = JSON.parse(await gh(["api", "repos/{owner}/{repo}", "--jq", "{id: .id, owner: .owner.login, type: .owner.type}"]));
    return { id: Number(j.id), plan: await ownerPlan(j.owner, j.type) };
  },
  async viewer() { try { return (await gh(["api", "user", "--jq", ".login"])).trim() || null; } catch { return null; } },
  itemKind: (i) => orNull(async () => {
    const j = JSON.parse(await gh(["api", `repos/{owner}/{repo}/issues/${num(i)}`, "--jq", "{pull: (.pull_request != null)}"]));
    return j.pull ? "pull" : "issue";
  }),
  issueItem: (i) => orNull(async () => parseIssueItem(JSON.parse(await gh(["issue", "view", num(i), "--json", ISSUE_FIELDS])))),
  pullRequestItem: (i) => orNull(async () => parsePullRequestItem(JSON.parse(await gh(["pr", "view", num(i), "--json", PR_ITEM_FIELDS])))),
};

// ---- the writes. Nothing above this line can change a repository. -----------

const kindWord = (i) => { need(i.kind === "pull" || i.kind === "issue", "kind"); return i.kind === "pull" ? "pr" : "issue"; };

export const writes = {
  async merge(i) {
    need(["merge", "squash", "rebase"].includes(i.method), "method");
    await ghWrite(["pr", "merge", num(i), `--${i.method}`]);
    return {};
  },
  async createPullRequest(i) {
    const args = ["pr", "create", "--head", str(i, "branch"), "--base", str(i, "base"), "--title", str(i, "title"), "--body", str(i, "body"), ...(i.draft ? ["--draft"] : [])];
    const stdout = await ghWrite(args);
    const made = parsePullRequestUrl(stdout);
    if (!made) throw new Error(`gh opened the pull request but did not print its URL: ${stdout.trim()}`);
    return made;
  },
  async upload(i, fetchFn = fetch) {
    const file = { name: str(i, "name"), contentType: str(i, "contentType"), bytes: readFileSync(str(i, "path")) };
    const [{ id }, token] = await Promise.all([reads.repository(), ghWrite(["auth", "token"])]);
    const req = uploadRequest(file, id, token.trim());
    const res = await fetchFn(req.url, req.init);
    const text = await res.text();
    const url = res.status === 201 ? parseUploadAnswer(text) : null;
    return url ? { url } : { refused: { status: res.status, body: text } };
  },
  async comment(i) {
    const stdout = await ghWrite([kindWord(i), "comment", num(i), "--body", str(i, "body")]);
    return { url: stdout.trim().split("\n").filter(Boolean).at(-1) ?? "" };
  },
  async review(i) {
    const flag = { approve: "--approve", request_changes: "--request-changes", comment: "--comment" }[i.event];
    need(flag, "event");
    await ghWrite(["pr", "review", num(i), flag, ...(i.body ? ["--body", str(i, "body")] : [])]);
    return {};
  },
  async close(i) { await ghWrite([kindWord(i), "close", num(i)]); return {}; },
  async reopen(i) { await ghWrite([kindWord(i), "reopen", num(i)]); return {}; },
};

// ---- the command ---------------------------------------------------------------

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
