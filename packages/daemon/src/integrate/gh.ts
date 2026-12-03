/**
 * The GitHub forge: `Forge` (`forge.ts`) through the `gh` command line.
 *
 * This file is the only place that starts a `gh` process. Tests pass a fake
 * host, so no test reaches the network and no test merges anything.
 *
 * Two rules hold here:
 *  - `read` refuses a command that can change state. The allow-list below is
 *    the whole of it, and `assertReadOnly` proves the refusal.
 *  - `mergePullRequest`, `createPullRequest`, `commentPullRequest`,
 *    `uploadAttachment`, `reviewPullRequest`, `commentIssue`, `closeItem` and
 *    `reopenItem` are the only methods that change anything. They sit
 *    together at the end, so a reader can see every mutation in one place,
 *    and a forge has none of them unless it was built with it.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitHubComment, GitHubIssue, GitHubPullRequest, GitHubReview, RunIssue, RunPullRequest } from "@covey/protocol";
import type { OwnerPlan } from "./attach.js";
import { summariseCheck } from "./checks.js";
import { UploadRefused, type AttachmentUpload, type BranchCommit, type CommentEntry, type Forge, type ForgeOptions, type ItemKind, type PullRequestFacts, type ReviewEntry, type RollupEntry } from "./forge.js";
import { unsign } from "./sign.js";

const run = promisify(execFile);

/** Longest one `gh` or `git` call may take. GitHub is slow under load. */
const CALL_TIMEOUT_MS = 30_000;

/** Where the web form sends a user attachment. Not in the REST or GraphQL docs; verified 2026-09-21. */
export const UPLOAD_URL = "https://uploads.github.com/user-attachments/assets";


// ---- the read-only guard ----------------------------------------------------

/** The `gh` commands the read path may run, as `<command> <subcommand>`. */
const READ_ONLY_GH = new Set([
  "pr view",
  "pr list",
  "pr diff",
  "pr checks",
  "issue view",
  "issue list",
  "run view",
  "run list",
  "repo view",
  "repo list",
  "config get",
  "api",
]);

/**
 * Refuse any `gh` call that can change state. The read path passes every
 * argument list through here first, so a mutation cannot reach the process
 * table by mistake — a wrong subcommand throws instead.
 *
 * `gh api` needs its own test. A method other than GET, or any field flag,
 * makes the call a write however the path is spelled.
 */
export function assertReadOnly(args: string[]): void {
  const words = args.filter((a) => !a.startsWith("-"));
  const command = words[0] ?? "";
  const key = READ_ONLY_GH.has(command) ? command : `${command} ${words[1] ?? ""}`;
  if (!READ_ONLY_GH.has(key)) {
    throw new Error(`gh ${key.trim()} is not a read-only command; the read path refuses it`);
  }
  if (command !== "api") return;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-X" || a === "--method") {
      const method = (args[i + 1] ?? "").toUpperCase();
      if (method !== "GET") throw new Error(`gh api --method ${method} writes; the read path refuses it`);
    }
    if (a.startsWith("--method=")) {
      const method = a.slice("--method=".length).toUpperCase();
      if (method !== "GET") throw new Error(`gh api --method ${method} writes; the read path refuses it`);
    }
    // `-f` / `-F` / `--input` make gh send a body, which turns the call into a POST.
    if (a === "-f" || a === "-F" || a === "--field" || a === "--raw-field" || a === "--input") {
      throw new Error(`gh api ${a} sends a body, which writes; the read path refuses it`);
    }
  }
}

// ---- the real host ----------------------------------------------------------

/**
 * `gh` in a checkout, with no `--repo`: the remote of the checkout is the
 * repository, exactly as it is for the agent that works there. `gh api` reads
 * the same remote through its `{owner}` and `{repo}` placeholders.
 */
async function gh(cwd: string, args: string[]): Promise<string> {
  assertReadOnly(args);
  const { stdout } = await run("gh", args, { cwd, timeout: CALL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

const PR_FIELDS = [
  "number", "url", "title", "author", "headRefName", "baseRefName", "headRefOid", "state", "isDraft",
  "mergeable", "mergeStateStatus", "reviewDecision", "additions", "deletions", "files", "statusCheckRollup",
  "reviews", "comments",
].join(",");

/** The line comments of a pull request, one JSON row each, as the watch reads them. */
const LINE_COMMENTS_JQ = "[.[] | {id: (.id | tostring), author: (.user.login // \"\"), body: (.body // \"\"), createdAt: .created_at, url: .html_url, path: .path, line: (.line // .original_line)}]";

/** The shape `gh pr view --json` prints, as `PullRequestFacts`. Pure, so a test can feed it real output. */
export function parsePullRequest(j: any): PullRequestFacts {
  return {
    number: j.number,
    url: String(j.url ?? ""),
    title: String(j.title ?? ""),
    author: j.author?.login ? String(j.author.login) : null,
    headRefName: j.headRefName,
    baseRefName: j.baseRefName,
    headRefOid: j.headRefOid,
    state: j.state,
    isDraft: !!j.isDraft,
    mergeable: j.mergeable ?? "UNKNOWN",
    mergeStateStatus: j.mergeStateStatus ?? "UNKNOWN",
    reviewDecision: String(j.reviewDecision ?? ""),
    additions: j.additions ?? 0,
    deletions: j.deletions ?? 0,
    files: (j.files ?? []).map((f: { path: string }) => f.path),
    checks: j.statusCheckRollup ?? [],
    reviews: (j.reviews ?? []).map((r: any): ReviewEntry => ({
      id: String(r.id ?? ""),
      author: String(r.author?.login ?? ""),
      state: String(r.state ?? ""),
      body: String(r.body ?? ""),
      submittedAt: r.submittedAt ?? null,
      url: r.url ?? null,
    })),
    comments: (j.comments ?? []).map((c: any): CommentEntry => ({
      id: String(c.id ?? ""),
      author: String(c.author?.login ?? ""),
      body: String(c.body ?? ""),
      createdAt: c.createdAt ?? null,
      url: c.url ?? null,
      path: null,
      line: null,
    })),
  };
}

/** What a parser needs beside the JSON: who reads, and when. */
export interface ItemContext {
  viewer: string | null;
  readAt: string;
}

const ISSUE_FIELDS = "number,title,body,state,author,url,createdAt,closedAt,labels,comments";
const PR_ITEM_FIELDS = [
  "number", "title", "body", "state", "isDraft", "author", "url", "createdAt", "closedAt", "mergedAt",
  "headRefName", "baseRefName", "mergeable", "reviewDecision", "additions", "deletions", "files",
  "statusCheckRollup", "reviews", "comments", "labels",
].join(",");

function itemBase(j: any, ctx: ItemContext) {
  return {
    number: Number(j.number),
    title: String(j.title ?? ""),
    url: String(j.url ?? ""),
    author: j.author?.login ? String(j.author.login) : null,
    body: String(j.body ?? ""),
    createdAt: j.createdAt ?? null,
    closedAt: j.closedAt ?? null,
    labels: (j.labels ?? []).map((l: any) => String(l?.name ?? l ?? "")).filter(Boolean),
    // The signature covey writes into a comment is for the watch to read, and
    // GitHub renders it as nothing. Covey's own markdown escapes it, so it is
    // taken out here: `itemBase` is the one place a client's comment body comes
    // from, which is why it is the one place that strips it.
    comments: (j.comments ?? []).map((c: any): GitHubComment => ({
      author: String(c.author?.login ?? ""),
      body: unsign(String(c.body ?? "")),
      createdAt: c.createdAt ?? null,
      url: c.url ?? null,
    })),
    viewer: ctx.viewer,
    readAt: ctx.readAt,
  };
}

/** The shape `gh issue view --json` prints, as the client shows it. Pure, so a test can feed it real output. */
export function parseIssueItem(j: any, ctx: ItemContext): GitHubIssue {
  return { kind: "issue", ...itemBase(j, ctx), state: String(j.state ?? "").toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN" };
}

/** The shape `gh pr view --json` prints, as the client shows it. Pure, so a test can feed it real output. */
export function parsePullRequestItem(j: any, ctx: ItemContext): GitHubPullRequest {
  const state = String(j.state ?? "").toUpperCase();
  return {
    kind: "pull",
    ...itemBase(j, ctx),
    state: state === "MERGED" ? "MERGED" : state === "CLOSED" ? "CLOSED" : "OPEN",
    isDraft: !!j.isDraft,
    headRefName: String(j.headRefName ?? ""),
    baseRefName: String(j.baseRefName ?? ""),
    mergeable: String(j.mergeable ?? "UNKNOWN"),
    reviewDecision: String(j.reviewDecision ?? ""),
    additions: Number(j.additions ?? 0),
    deletions: Number(j.deletions ?? 0),
    files: (j.files ?? []).map((f: { path: string }) => f.path),
    checks: ((j.statusCheckRollup ?? []) as RollupEntry[]).map(summariseCheck),
    reviews: (j.reviews ?? []).map((r: any): GitHubReview => ({
      author: String(r.author?.login ?? ""),
      state: String(r.state ?? ""),
      body: String(r.body ?? ""),
      submittedAt: r.submittedAt ?? null,
      url: r.url ?? null,
    })),
    mergedAt: j.mergedAt ?? null,
  };
}

/**
 * The GitHub forge in one checkout. Each group of verbs is built by its own
 * function below, and the writes are added last, only as `options` allows.
 */
export function githubForge(options: ForgeOptions): Forge {
  const { cwd } = options;
  const host: Forge = {
    kind: "github",
    ...pullRequestReads(cwd),
    ...issueReads(cwd),
    ...repositoryReads(cwd),
    ...itemReads(cwd),
  };
  addWrites(host, options);
  return host;
}

/** What the watch and a run read about a pull request. */
function pullRequestReads(cwd: string): Pick<Forge, "pullRequest" | "pullRequestByNumber" | "reviewComments" | "runPullRequest"> {
  // `gh pr view` takes a branch name or a number. Either way, no pull request
  // is a null and not an error, because "none yet" is an ordinary answer.
  const view = async (ref: string): Promise<PullRequestFacts | null> => {
    let out: string;
    try {
      out = await gh(cwd, ["pr", "view", ref, "--json", PR_FIELDS]);
    } catch {
      return null;
    }
    return parsePullRequest(JSON.parse(out));
  };
  return {
    pullRequest: (branch) => view(branch),
    pullRequestByNumber: (number) => view(String(number)),

    async reviewComments(number) {
      try {
        const out = await gh(cwd, ["api", `repos/{owner}/{repo}/pulls/${number}/comments`, "--paginate", "--jq", LINE_COMMENTS_JQ]);
        // `--paginate` prints one array per page; the pages are concatenated.
        const rows: CommentEntry[] = [];
        for (const page of out.split("\n").filter((l) => l.trim())) rows.push(...(JSON.parse(page) as CommentEntry[]));
        return rows.map((c) => ({ ...c, line: typeof c.line === "number" ? c.line : null }));
      } catch {
        return [];
      }
    },

    async runPullRequest(branch) {
      let out: string;
      try {
        out = await gh(cwd, ["pr", "list", "--head", branch, "--state", "all", "--limit", "1", "--json", "number,title,url,state,isDraft,headRefName"]);
      } catch (e) {
        throw new Error(ghError(e));
      }
      return parseRunPullRequest(out, branch, new Date().toISOString());
    },
  };
}

/** What the loop and a run read about an issue. */
function issueReads(cwd: string): Pick<Forge, "issue" | "runIssues"> {
  const viewIssue = async (n: number): Promise<{ n: number; out: string } | { n: number; error: string }> => {
    try {
      return { n, out: await gh(cwd, ["issue", "view", String(n), "--json", "number,title,url,state,labels"]) };
    } catch (e) {
      return { n, error: ghError(e) };
    }
  };
  return {
    async issue(number) {
      try {
        const out = await gh(cwd, ["issue", "view", String(number), "--json", "number,title,url,state"]);
        const j = JSON.parse(out) as Record<string, unknown>;
        return { number: Number(j.number), title: String(j.title ?? ""), url: String(j.url ?? ""), state: String(j.state ?? "") };
      } catch {
        return null;
      }
    },

    async runIssues(numbers) {
      const issues: RunIssue[] = [];
      const errors: string[] = [];
      // Six at a time: enough that twenty issues take one round trip's worth of
      // wall clock, few enough that the API does not start refusing.
      for (let i = 0; i < numbers.length; i += 6) {
        for (const a of await Promise.all(numbers.slice(i, i + 6).map(viewIssue))) {
          if (!("out" in a)) { errors.push(`#${a.n}: ${a.error}`); continue; }
          const issue = parseRunIssue(a.out);
          if (issue) issues.push(issue);
          else errors.push(`#${a.n}: gh answered something that is not JSON`);
        }
      }
      issues.sort((a, b) => a.number - b.number);
      return { issues, error: errors.length ? errors.join(" · ") : null };
    },
  };
}

/** What the staleness test, the audit and an upload read about the repository. */
function repositoryReads(cwd: string): Pick<Forge, "baseHead" | "repository" | "revList"> {
  // `origin/<branch>` is a local ref and goes stale, and a stale ref is exactly
  // what the audit must not read: the commits it looks for were pushed a minute
  // ago. Fetch once per host, and share the one fetch between every branch.
  let fetched: Promise<void> | null = null;
  const fetchOnce = () => (fetched ??= run("git", ["fetch", "--quiet", "origin"], { cwd, timeout: CALL_TIMEOUT_MS })
    .then(() => undefined, () => undefined));
  return {
    async baseHead(base) {
      try {
        const out = await gh(cwd, ["api", `repos/{owner}/{repo}/commits/${base}`, "--jq", "{oid:.sha,committedAt:.commit.committer.date}"]);
        const j = JSON.parse(out) as { oid?: string; committedAt?: string };
        return j.oid && j.committedAt ? { oid: j.oid, committedAt: j.committedAt } : null;
      } catch {
        return null;
      }
    },

    async repository() {
      const out = await gh(cwd, ["api", "repos/{owner}/{repo}", "--jq", "{id: .id, owner: .owner.login, type: .owner.type}"]);
      const j = JSON.parse(out) as { id: number; owner: string; type: string };
      return { id: Number(j.id), plan: await ownerPlan(cwd, j.owner, j.type) };
    },

    async revList(base, branch) {
      await fetchOnce();
      try {
        const { stdout } = await run(
          "git",
          ["rev-list", "--format=%H%x09%s", "--no-commit-header", `origin/${base}..origin/${branch}`],
          { cwd, timeout: CALL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
        );
        return parseRevList(stdout);
      } catch {
        return [];
      }
    },
  };
}

/**
 * The plan is on `/user` for the owner's own repository and on `/orgs/<o>`
 * for an organisation's, and each answers `null` for a token without the
 * scope to read it. `unknown` then, and the caller applies the free cap.
 */
async function ownerPlan(cwd: string, owner: string, type: string): Promise<OwnerPlan> {
  try {
    const path = type === "Organization" ? `orgs/${owner}` : "user";
    const out = await gh(cwd, ["api", path, "--jq", "{login: .login, plan: .plan.name}"]);
    const j = JSON.parse(out) as { login?: string; plan?: string | null };
    if (type !== "Organization" && j.login !== owner) return "unknown";
    if (!j.plan) return "unknown";
    return j.plan === "free" ? "free" : "paid";
  } catch {
    return "unknown";
  }
}

/** What the item view (#108) reads for one number. */
function itemReads(cwd: string): Pick<Forge, "itemKind" | "issueItem" | "pullRequestItem"> {
  // The login `gh` acts as, read once per host: the client shows it beside
  // the actions, so a person knows whose name a review goes out under.
  let viewer: Promise<string | null> | null = null;
  const login = () => (viewer ??= gh(cwd, ["api", "user", "--jq", ".login"]).then((o) => o.trim() || null, () => null));
  return {
    async itemKind(number) {
      try {
        const out = await gh(cwd, ["api", `repos/{owner}/{repo}/issues/${number}`, "--jq", "{pull: (.pull_request != null)}"]);
        return (JSON.parse(out) as { pull: boolean }).pull ? "pull" : "issue";
      } catch {
        return null;
      }
    },

    async issueItem(number) {
      try {
        const [out, viewer] = await Promise.all([gh(cwd, ["issue", "view", String(number), "--json", ISSUE_FIELDS]), login()]);
        return parseIssueItem(JSON.parse(out), { viewer, readAt: new Date().toISOString() });
      } catch {
        return null;
      }
    },

    async pullRequestItem(number) {
      try {
        const [out, viewer] = await Promise.all([gh(cwd, ["pr", "view", String(number), "--json", PR_ITEM_FIELDS]), login()]);
        return parsePullRequestItem(JSON.parse(out), { viewer, readAt: new Date().toISOString() });
      } catch {
        return null;
      }
    },
  };
}

// ---- the writes. Nothing above this line can change a repository. -------

/** Give `host` the writes `options` allows, and no other. */
function addWrites(host: Forge, options: ForgeOptions): void {
  const { cwd } = options;
  if (options.allowMerge) {
    host.mergePullRequest = async (number, method) => {
      // Everything above refuses before it gets here; this call trusts that
      // and does the merge.
      await run("gh", ["pr", "merge", String(number), `--${method}`], { cwd, timeout: CALL_TIMEOUT_MS });
    };
  }
  if (options.allowCreate) {
    host.createPullRequest = async (draft) => {
      // The branch goes up first: `gh pr create` needs it on the remote, and
      // asks a question nobody can answer when it is not.
      await run("git", ["push", "--set-upstream", "origin", draft.branch], { cwd, timeout: CALL_TIMEOUT_MS });
      const args = ["pr", "create", "--head", draft.branch, "--base", draft.base, "--title", draft.title, "--body", draft.body, ...(draft.draft ? ["--draft"] : [])];
      const { stdout } = await run("gh", args, { cwd, timeout: CALL_TIMEOUT_MS });
      const url = parsePullRequestUrl(stdout);
      if (!url) throw new Error(`gh opened the pull request but did not print its URL: ${stdout.trim()}`);
      return url;
    };
  }
  if (options.allowAttach) host.uploadAttachment = (file) => uploadAttachment(host, options, file);
  if (options.allowComment) {
    const comment = (what: "pr" | "issue") => async (number: number, body: string) => {
      const { stdout } = await run("gh", [what, "comment", String(number), "--body", body], { cwd, timeout: CALL_TIMEOUT_MS });
      return { url: stdout.trim().split("\n").filter(Boolean).at(-1) ?? "" };
    };
    host.commentPullRequest = comment("pr");
    host.commentIssue = comment("issue");
  }
  if (options.allowReview) {
    host.reviewPullRequest = async (number, event, body) => {
      const flag = event === "approve" ? "--approve" : event === "request_changes" ? "--request-changes" : "--comment";
      // `gh` refuses a review that asks for changes, or only comments, with
      // no body; the engine checks that first so the refusal is readable.
      await run("gh", ["pr", "review", String(number), flag, ...(body ? ["--body", body] : [])], { cwd, timeout: CALL_TIMEOUT_MS });
    };
  }
  if (options.allowClose) {
    const change = (to: "close" | "reopen") => async (number: number, kind: ItemKind) => {
      await run("gh", [kind === "pull" ? "pr" : "issue", to, String(number)], { cwd, timeout: CALL_TIMEOUT_MS });
    };
    host.closeItem = change("close");
    host.reopenItem = change("reopen");
  }
}

/** Put one file up as a user attachment, with the token `gh` holds. */
async function uploadAttachment(host: Forge, options: ForgeOptions, file: AttachmentUpload): Promise<{ url: string }> {
  // The token is the one `gh` holds, read once per upload and never
  // stored: this host is built per request and dropped after it.
  const [{ id }, { stdout: token }] = await Promise.all([
    host.repository(),
    run("gh", ["auth", "token"], { cwd: options.cwd, timeout: CALL_TIMEOUT_MS }),
  ]);
  const req = uploadRequest(file, id, token.trim());
  const res = await (options.fetch ?? fetch)(req.url, req.init);
  const text = await res.text();
  if (res.status !== 201) throw new UploadRefused(res.status, text);
  const url = parseUploadAnswer(text);
  if (!url) throw new UploadRefused(res.status, text);
  return { url };
}

/** The one request the upload makes, exactly as the web form makes it. Pure, for the test. */
export function uploadRequest(file: AttachmentUpload, repositoryId: number, token: string): { url: string; init: RequestInit } {
  const q = new URLSearchParams({ name: file.name, content_type: file.contentType, repository_id: String(repositoryId) });
  return {
    url: `${UPLOAD_URL}?${q}`,
    init: {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": file.contentType },
      body: new Uint8Array(file.bytes),
    },
  };
}

/** The URL in the attachment route's answer, or null when the answer is not the JSON it gives on 201. Pure, for the test. */
export function parseUploadAnswer(text: string): string | null {
  try {
    const j = JSON.parse(text) as { url?: unknown };
    return typeof j.url === "string" && /^https:\/\/github\.com\/user-attachments\/assets\//.test(j.url) ? j.url : null;
  } catch {
    return null;
  }
}

/** The URL `gh pr create` prints, and the number in it. Pure, for the test. */
export function parsePullRequestUrl(stdout: string): { number: number; url: string } | null {
  for (const line of stdout.split("\n").reverse()) {
    const m = line.trim().match(/^(https?:\/\/\S+\/pull\/(\d+))\/?$/);
    if (m) return { number: Number(m[2]), url: m[1]! };
  }
  return null;
}

/** Split `<sha>\t<subject>` lines. Kept pure so a test can feed it real output. */
export function parseRevList(stdout: string): BranchCommit[] {
  const commits: BranchCommit[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) {
      commits.push({ sha: line.trim(), subject: "" });
      continue;
    }
    commits.push({ sha: line.slice(0, tab).trim(), subject: line.slice(tab + 1).trim() });
  }
  return commits;
}

/**
 * What went wrong with a `gh` call, in words the user can act on. One
 * mapping for every caller, so a logged-out machine reads the same in a run's
 * issue list and in the repository pick.
 */
export function ghError(e: unknown): string {
  const err = e as { code?: string; stderr?: string; message?: string };
  if (err?.code === "ENOENT") return "gh is not installed on this machine";
  const text = String(err?.stderr ?? err?.message ?? e).trim();
  if (/auth login|not logged in|authentication/i.test(text)) return "gh is not logged in on this machine: run `gh auth login` there";
  return text.split("\n").filter(Boolean)[0] ?? "gh failed";
}

/** One issue as `gh issue view --json number,title,url,state,labels` prints it, or null for output that is not JSON. Pure, for the test. */
export function parseRunIssue(out: string): RunIssue | null {
  let j: { number?: unknown; title?: unknown; url?: unknown; state?: unknown; labels?: unknown };
  try { j = JSON.parse(out); } catch { return null; }
  return {
    number: Number(j.number),
    title: String(j.title ?? ""),
    url: String(j.url ?? ""),
    state: String(j.state ?? ""),
    labels: Array.isArray(j.labels) ? j.labels.map((l: { name?: unknown } | string) => String(typeof l === "string" ? l : l?.name ?? l)) : [],
  };
}

/**
 * The first pull request `gh pr list --json` prints, or null when there is
 * none. Identity and state only. Whether the change *may merge*, and in what
 * order it should, is issue #45; this read must not grow a `mergeable` field.
 * Pure, for the test.
 */
export function parseRunPullRequest(out: string, branch: string, readAt: string): RunPullRequest | null {
  let list: unknown;
  try { list = JSON.parse(out); } catch { return null; }
  const pr = Array.isArray(list) ? (list[0] as { number?: unknown; title?: unknown; url?: unknown; state?: unknown; isDraft?: unknown; headRefName?: unknown } | undefined) : null;
  if (!pr) return null;
  return {
    number: Number(pr.number),
    title: String(pr.title ?? ""),
    url: String(pr.url ?? ""),
    state: String(pr.state ?? ""),
    isDraft: !!pr.isDraft,
    headRefName: String(pr.headRefName ?? branch),
    readAt,
  };
}
