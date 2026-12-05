/**
 * The verbs of a forge (#251, step 2): the list covey owns, and the shape of
 * each answer.
 *
 * A forge preset is a set of commands, one for each verb, and each command
 * prints JSON. Covey owns this list and the schema of every answer. The
 * preset only says *how* a verb is done, and never *whether* it is a read or
 * a write: this table says that, so a preset cannot call a merge a read.
 *
 * What stays in code is every decision: news, review sign-off, merge
 * readiness, signatures and round budgets. A verb gives facts or does one
 * act, and covey joins the small verbs (an upload and a comment make an image
 * on a comment).
 */
import type { BaseHead, GitHubIssue, GitHubPullRequest, RunIssue, RunPullRequest } from "@covey/protocol";
import type { OwnerPlan } from "./attach.js";
import type { CommentEntry, IssueFacts, ItemKind, PullRequestFacts, ReviewEntry, RepositoryFacts, RollupEntry } from "./forge.js";
import { bool, int, list, lit, nullable, opt, shape, str, type Schema } from "./schema.js";

/** What a command prints for an item view: covey adds the viewer and the time it read. */
export type IssueItemAnswer = Omit<GitHubIssue, "viewer" | "readAt">;
/** The same, and the checks are the forge's raw rows: covey summarises them. */
export type PullRequestItemAnswer = Omit<GitHubPullRequest, "viewer" | "readAt" | "checks"> & { checks: RollupEntry[] };
/** A pull request of a run: covey stamps the time it read it. */
export type RunPullRequestAnswer = Omit<RunPullRequest, "readAt">;
/** An upload either gives a URL or says what the forge answered. */
export type UploadAnswer = { url: string } | { refused: { status: number; body: string } };

const nullStr = nullable(str);

const rollup: Schema<RollupEntry> = shape<RollupEntry>({
  __typename: opt(str), name: opt(str), context: opt(str), workflowName: opt(str), status: opt(str), conclusion: opt(str),
  state: opt(str), startedAt: opt(str), completedAt: opt(str), createdAt: opt(str), detailsUrl: opt(str), targetUrl: opt(str),
});

const review: Schema<ReviewEntry> = shape<ReviewEntry>({ id: str, author: str, state: str, body: str, submittedAt: nullStr, url: nullStr });

const comment: Schema<CommentEntry> = shape<CommentEntry>({ id: str, author: str, body: str, createdAt: nullStr, url: nullStr, path: nullStr, line: nullable(int) });

const pullRequest: Schema<PullRequestFacts> = shape<PullRequestFacts>({
  number: int, url: str, title: str, author: nullStr, headRefName: str, baseRefName: str, headRefOid: str, state: str, isDraft: bool,
  mergeable: lit("MERGEABLE", "CONFLICTING", "UNKNOWN"), mergeStateStatus: str, reviewDecision: str,
  additions: int, deletions: int, files: list(str), checks: list(rollup), reviews: list(review), comments: list(comment),
});

const issueFacts: Schema<IssueFacts> = shape<IssueFacts>({ number: int, title: str, url: str, state: str });
const runIssue: Schema<RunIssue> = shape<RunIssue>({ number: int, title: str, url: str, state: str, labels: list(str) });
const runPullRequest: Schema<RunPullRequestAnswer> = shape<RunPullRequestAnswer>({ number: int, title: str, url: str, state: str, isDraft: bool, headRefName: str });
const baseHead: Schema<BaseHead> = shape<BaseHead>({ oid: str, committedAt: str });
const repository: Schema<RepositoryFacts> = shape<RepositoryFacts>({ id: int, plan: lit<OwnerPlan>("free", "paid", "unknown") });

const itemComment = shape<GitHubIssue["comments"][number]>({ author: str, body: str, createdAt: nullStr, url: nullStr });
const itemReview = shape<GitHubPullRequest["reviews"][number]>({ author: str, state: str, body: str, submittedAt: nullStr, url: nullStr });

const issueItem: Schema<IssueItemAnswer> = shape<IssueItemAnswer>({
  kind: lit("issue"), number: int, title: str, url: str, author: nullStr, body: str, createdAt: nullStr, closedAt: nullStr,
  labels: list(str), comments: list(itemComment), state: lit("OPEN", "CLOSED"),
});

const pullRequestItem: Schema<PullRequestItemAnswer> = shape<PullRequestItemAnswer>({
  kind: lit("pull"), number: int, title: str, url: str, author: nullStr, body: str, createdAt: nullStr, closedAt: nullStr,
  labels: list(str), comments: list(itemComment), state: lit("OPEN", "CLOSED", "MERGED"), isDraft: bool,
  headRefName: str, baseRefName: str, mergeable: str, reviewDecision: str, additions: int, deletions: int, files: list(str),
  checks: list(rollup), reviews: list(itemReview), mergedAt: nullStr,
});

const done = shape<Record<string, never>>({});
const urlOnly = shape<{ url: string }>({ url: str });
const upload: Schema<UploadAnswer> = {
  check: (v, path) => {
    if (v && typeof v === "object" && "refused" in v) return shape<{ refused: { status: number; body: string } }>({ refused: shape<{ status: number; body: string }>({ status: int, body: str }) }).check(v, path);
    return urlOnly.check(v, path);
  },
};

/** One verb: whether it reads or writes, and the shape of what its command prints. */
export interface VerbSpec<T = unknown> {
  mode: "read" | "write";
  /** Said in `covey forge`, so a person knows what the verb takes. */
  takes: string;
  answer: Schema<T>;
  /** A limit longer than the runner's own, for a verb that moves bytes. */
  timeoutMs?: number;
}

const read = <T>(takes: string, answer: Schema<T>): VerbSpec<T> => ({ mode: "read", takes, answer });
const write = <T>(takes: string, answer: Schema<T>, timeoutMs?: number): VerbSpec<T> => ({ mode: "write", takes, answer, ...(timeoutMs ? { timeoutMs } : {}) });

/** The upload moves a video of up to 100 MB inside the command, so it gets minutes and not seconds. */
export const UPLOAD_TIMEOUT_MS = 5 * 60_000;

/**
 * Every verb. The answer of a read that may find nothing is nullable, and a
 * command that prints `null` says "none". A command that fails says why on
 * stderr, and covey never turns a failure into "none".
 */
export const VERBS = {
  pullRequest: read("branch", nullable(pullRequest)),
  pullRequestByNumber: read("number", nullable(pullRequest)),
  reviewComments: read("number", list(comment)),
  issue: read("number", nullable(issueFacts)),
  runIssue: read("number", runIssue),
  runPullRequest: read("branch", nullable(runPullRequest)),
  baseHead: read("base", nullable(baseHead)),
  repository: read("nothing", repository),
  viewer: read("nothing", nullStr),
  itemKind: read("number", nullable(lit<ItemKind>("issue", "pull"))),
  issueItem: read("number", nullable(issueItem)),
  pullRequestItem: read("number", nullable(pullRequestItem)),
  merge: write("number, method", done),
  createPullRequest: write("branch, base, title, body, draft", shape<{ number: number; url: string }>({ number: int, url: str })),
  upload: write("path, name, contentType", upload, UPLOAD_TIMEOUT_MS),
  comment: write("number, kind, body", urlOnly),
  review: write("number, event, body", done),
  close: write("number, kind", done),
  reopen: write("number, kind", done),
} satisfies Record<string, VerbSpec<unknown>>;

export type VerbName = keyof typeof VERBS;
export const VERB_NAMES = Object.keys(VERBS) as VerbName[];
export const READ_VERBS = VERB_NAMES.filter((v) => VERBS[v].mode === "read");
export const WRITE_VERBS = VERB_NAMES.filter((v) => VERBS[v].mode === "write");

/** The type a verb's command answers with. */
export type Answer<V extends VerbName> = (typeof VERBS)[V] extends VerbSpec<infer T> ? T : never;

/** Whether a name is a verb of this covey. */
export const isVerb = (name: string): name is VerbName => Object.prototype.hasOwnProperty.call(VERBS, name);
