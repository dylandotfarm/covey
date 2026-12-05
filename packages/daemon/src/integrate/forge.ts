/**
 * The contract between covey's loop and a forge: the service that hosts a
 * repository and the work around it — pull requests, issues, checks, reviews
 * and comments (#251).
 *
 * The watch, the reviewer, the merge and the item view are written once,
 * against `Forge`, and never against a forge's own command line. Each forge
 * is a CLI-backed implementation, so a machine authenticates its own way
 * (#157) and covey stores no forge token. GitHub through `gh` is the one
 * forge today (`gh.ts`); a test uses `fakeHost` (`testHost.ts`).
 *
 * The words are GitHub's, because GitHub came first: a forge that calls its
 * change a "merge request" maps it onto `pullRequest`, and its pipeline jobs
 * onto `RollupEntry`. Everything above this file is pure: it takes the facts
 * a forge returns and gives a verdict.
 *
 * A forge's writes are optional methods. A forge has a write only when it was
 * built with the matching `allow…` flag, so a forge built for a read cannot
 * change anything.
 */
import type { BaseHead, GitHubIssue, GitHubPullRequest, MemberDiff, Project, RunIssue, RunPullRequest } from "@covey/protocol";
import type { OwnerPlan } from "./attach.js";

/** The forges covey can speak to. */
export type ForgeKind = "github" | "local";

/** The forge kinds a manifest may name. */
export const FORGE_KINDS: readonly ForgeKind[] = ["github", "local"];

/**
 * True for a remote that is a place on a disk: `/srv/repo.git`, `../repo`,
 * `~/repo` or `file:///srv/repo`. Such a repository has no forge behind it.
 */
export function isPathRemote(url: string | undefined): boolean {
  const u = (url ?? "").trim();
  return /^(\/|\.\.?\/|~\/|file:\/\/)/.test(u) || /^[A-Za-z]:[\\/]/.test(u);
}

/**
 * Which forge a project's loop speaks to. The one place that decides, so a
 * second forge adds its answer here and nowhere else. A repository whose
 * remote is a path on a disk has no forge: its loop is git alone (`local`).
 * Every other repository is GitHub's, which is what covey assumed before
 * there was a choice.
 */
export function forgeKind(project: Pick<Project, "kind" | "remoteUrl" | "repositoryIdentity">): ForgeKind {
  return project.kind !== "local" && isPathRemote(project.remoteUrl) ? "local" : "github";
}

/** The raw shape of one entry of `gh pr view --json statusCheckRollup`. */
export interface RollupEntry {
  __typename?: string;
  name?: string;
  context?: string;
  workflowName?: string;
  /** CheckRun: `COMPLETED`, `IN_PROGRESS`, `QUEUED`, `WAITING`, `PENDING`. */
  status?: string;
  /** CheckRun: `SUCCESS`, `FAILURE`, `SKIPPED`, `CANCELLED`, `NEUTRAL`, ... */
  conclusion?: string;
  /** StatusContext: `SUCCESS`, `PENDING`, `FAILURE`, `ERROR`, `EXPECTED`. */
  state?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt?: string;
  detailsUrl?: string;
  targetUrl?: string;
}

/** Everything the gate, the queue and the watch read about one pull request. */
export interface PullRequestFacts {
  number: number;
  url: string;
  /** The one line the pull request is called, for a brief to name it. */
  title: string;
  /** The login that opened it, or null when `gh` did not say. */
  author: string | null;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  state: "OPEN" | "CLOSED" | "MERGED" | string;
  isDraft: boolean;
  mergeable: MemberDiff["mergeable"];
  mergeStateStatus: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty when no rule asks for a review. */
  reviewDecision: string;
  additions: number;
  deletions: number;
  files: string[];
  checks: RollupEntry[];
  /** Every review submitted on it, as `gh pr view --json reviews` lists them. */
  reviews: ReviewEntry[];
  /** The conversation comments, as `gh pr view --json comments` lists them. */
  comments: CommentEntry[];
}

/** One review on a pull request. */
export interface ReviewEntry {
  id: string;
  author: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED` or `PENDING`. */
  state: string;
  body: string;
  submittedAt: string | null;
  url: string | null;
}

/**
 * One comment on a pull request: a conversation comment, or a line comment
 * from a review. A line comment names its file and line; the other kind
 * leaves both null.
 */
export interface CommentEntry {
  id: string;
  author: string;
  body: string;
  createdAt: string | null;
  url: string | null;
  path: string | null;
  line: number | null;
}

/** What the watch reads about the issue a thread takes. */
export interface IssueFacts {
  number: number;
  title: string;
  url: string;
  state: string;
}

/** What `createPullRequest` needs. The branch is pushed first. */
export interface PullRequestDraft {
  branch: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

/** What an upload needs to know about the repository. */
export interface RepositoryFacts {
  /** GitHub's numeric id, which the attachment route files the upload under. */
  id: number;
  /** The plan of the owner, which sets the cap on a video. `unknown` when the token cannot read it. */
  plan: OwnerPlan;
}

/** One file for `uploadAttachment`. The bytes are read by the caller. */
export interface AttachmentUpload {
  name: string;
  contentType: string;
  bytes: Buffer;
}

/** One commit that a branch holds and the base branch does not. */
export interface BranchCommit {
  sha: string;
  subject: string;
}

/**
 * What the integration half asks of a forge and of `git`. Every method reads.
 * The methods that write are named so, and a forge has none of them unless it
 * was built with it.
 */
export interface Forge {
  /** Which forge this is. The engine picks one per project (`forgeKind`). */
  readonly kind: ForgeKind;
  /** The pull request on `branch`, or null when the member opened none. */
  pullRequest(branch: string): Promise<PullRequestFacts | null>;
  /** The pull request with this number, or null when there is none. */
  pullRequestByNumber(number: number): Promise<PullRequestFacts | null>;
  /** The line comments of every review on a pull request. */
  reviewComments(number: number): Promise<CommentEntry[]>;
  /** One issue, or null when `gh` cannot read it. */
  issue(number: number): Promise<IssueFacts | null>;
  /**
   * The issues a run's task list names. A number the forge cannot read is
   * left out and its reason goes in `error`, so one bad number does not cost
   * the operator the other nineteen.
   */
  runIssues(numbers: number[]): Promise<{ issues: RunIssue[]; error: string | null }>;
  /**
   * The newest pull request for a branch in any state, identity and state
   * only, or null when there is none. Throws when the forge cannot be read.
   */
  runPullRequest(branch: string): Promise<RunPullRequest | null>;
  /** The tip of the base branch, which the staleness test compares against. */
  baseHead(base: string): Promise<BaseHead | null>;
  /** `git rev-list origin/<base>..origin/<branch>`, newest first. */
  revList(base: string, branch: string): Promise<BranchCommit[]>;
  /** Merge a pull request. One of the two calls that change anything. */
  mergePullRequest?(number: number, method: "merge" | "squash" | "rebase"): Promise<void>;
  /** Push a branch and open a pull request for it. The second call that changes anything. */
  createPullRequest?(draft: PullRequestDraft): Promise<{ number: number; url: string }>;
  /** The repository's id and its owner's plan, which an upload needs. */
  repository(): Promise<RepositoryFacts>;
  /**
   * Put a file up as a user attachment, the kind GitHub renders inline, and
   * answer with its URL. The third write. A status other than 201 throws an
   * `UploadRefused` with the status and the body, whole, because the route is
   * undocumented and the answer is the only clue.
   */
  uploadAttachment?(file: AttachmentUpload): Promise<{ url: string }>;
  /** Leave a comment on a pull request. The fourth write. */
  commentPullRequest?(number: number, body: string): Promise<{ url: string }>;

  // ---- the item view (#108): what the client shows for one number ----

  /**
   * Whether a number names an issue or a pull request, or nothing. GitHub
   * numbers the two in one space, and the issues endpoint answers for both.
   */
  itemKind(number: number): Promise<ItemKind | null>;
  /** One issue, whole, as the client shows it. Null when `gh` cannot read it. */
  issueItem(number: number): Promise<GitHubIssue | null>;
  /** One pull request, whole, as the client shows it. Null when `gh` cannot read it. */
  pullRequestItem(number: number): Promise<GitHubPullRequest | null>;
  /** Submit a review on a pull request. The fifth write. */
  reviewPullRequest?(number: number, event: ReviewEvent, body: string): Promise<void>;
  /** Leave a comment on an issue. The sixth write, under the same flag as `commentPullRequest`. */
  commentIssue?(number: number, body: string): Promise<{ url: string }>;
  /** Close an issue or a pull request. The seventh write. */
  closeItem?(number: number, kind: ItemKind): Promise<void>;
  /** Reopen an issue or a pull request. The eighth write, under the same flag as `closeItem`. */
  reopenItem?(number: number, kind: ItemKind): Promise<void>;
}

export type ItemKind = "issue" | "pull";
export type ReviewEvent = "approve" | "request_changes" | "comment";

/** What `uploadAttachment` throws when the forge answers anything but 201. */
export class UploadRefused extends Error {
  constructor(public readonly status: number, public readonly body: string) {
    super(`GitHub answered HTTP ${status}`);
  }
}

/** How to build a forge: where it runs, and which writes it may make. */
export interface ForgeOptions {
  /** A checkout of the repository. Every call runs there. */
  cwd: string;
  /**
   * Let this forge merge. Off by default, so a forge built for a report or a dry
   * run has no way to change anything.
   */
  allowMerge?: boolean;
  /** Let this forge push a branch and open a pull request. Off by default, as above. */
  allowCreate?: boolean;
  /** Let this forge upload a user attachment. Off by default, as above. */
  allowAttach?: boolean;
  /** Let this forge comment on a pull request or an issue. Off by default, as above. */
  allowComment?: boolean;
  /** Let this forge submit a review. Off by default, as above. */
  allowReview?: boolean;
  /** Let this forge close and reopen an issue or a pull request. Off by default, as above. */
  allowClose?: boolean;
  /** The network, for the upload. A test hands in a function that reaches nothing. */
  fetch?: typeof fetch;
}
