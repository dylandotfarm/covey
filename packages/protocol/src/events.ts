/**
 * The events of covey (#251, step 3; the design is the comment on #248).
 *
 * An event says *that* a thing occurred. It is not an act and it is not a
 * rule: covey's pure decisions (`news`, `mergeReadiness`, `threadNews`, …)
 * turn facts into events, and a rule table chooses what follows each one.
 *
 * Every event has one shape and one `data` type for each kind. A kind has one
 * decider and one daemon that emits it: the daemon that holds a thread owns
 * its watch, its timer and its usage limit, so no event needs a dedupe across
 * machines.
 */

/** A reference to a thing outside covey, in one shape for every forge. */
export interface EventLink {
  kind: "pull" | "issue" | "thread" | "ticket" | "other";
  /** What a reader calls it: `#251`, `!12`, `ABC-7`. */
  label: string;
  url: string;
}

/** Who sees the event: the thread that wrote the change, or the one that reviews it. */
export type EventRole = "author" | "reviewer";

/** What each kind of event carries in `data`. */
export interface EventDataMap {
  /** `thread.openPullRequest` succeeded. */
  "pr.opened": { role: EventRole; number: number; url: string; branch: string; base: string; policy: "auto" | "manual"; reviews: number };
  /** `checksVerdict` and `mergeBlock`: the checks verdict, with what stands between green and merged. */
  "pr.checks": { role: EventRole; ci: "passing" | "failing" | "absent" | "stale"; head: string; failed: string[]; block: string | null };
  /** `mergeReadiness` answered ready. */
  "pr.ready": { role: EventRole; policy: "auto" | "manual"; head: string; method: string };
  /** The branch conflicts with its base. */
  "pr.conflict": { role: EventRole; head: string };
  /** The branch moved. A reviewer's news and never an author's. */
  "pr.pushed": { role: EventRole; head: string; was: string };
  /** A review on the forge. */
  "pr.review": { role: EventRole; author: string; state: string; body: string; url: string | null };
  /** A comment on the pull request; a thread's own comments never become events. */
  "pr.comment": { role: EventRole; author: string; body: string; url: string | null; path: string | null; line: number | null };
  /** The pull request merged. `by` is `covey` when the daemon merged it under `auto`. */
  "pr.merged": { role: EventRole; by: "covey" | null; method: string | null };
  "pr.closed": { role: EventRole };
  /** The daemon tried to merge under `auto` and the forge refused. */
  "pr.mergeFailed": { role: EventRole; error: string };
  /** `reviewDecide`: the thread of this event is the reviewer. */
  "review.signedOff": { author: string; number: number; signedOff: number; required: number; note: string | null };
  "review.changesRequested": { author: string; number: number; note: string | null };
  /** `dropReviewer`: the seat ended with no verdict. `watching` says whether the author still watches. */
  "review.dropped": { author: string; number: number; why: string; watching: boolean };
  /** `splitForBudget`: covey stops waking the thread for work. */
  "watch.budgetSpent": { role: EventRole; number: number; rounds: number; maxRounds: number; held: string[]; first: boolean };
  /** `thread.takeIssue`. */
  "issue.taken": { number: number; title: string | null };
  /** `fireTimers`. */
  "timer.fired": { round: number; note: string | null };
  /** `fireCheckIns`: the thread of this event is the supervisor. `news` is true when a member finished, failed or merged. */
  "members.checkIn": { members: string[]; news: boolean; machine: string | null };
  /** `armUsageLimit`. */
  "limit.hit": { round: number; dueAt: string; resetsAt: string | null };
  /** `fireLimits`. */
  "limit.reset": { round: number };
  /** `threadNews`, run in the daemon: the reader is the only one who can go on. */
  "thread.done": { lead: string; title: string };
  "thread.failed": { lead: string; title: string };
  "thread.waiting": { lead: string; title: string };
  /** The archive. */
  "thread.archived": { title: string };
  /** A reader clicked an action link in a reply (#277). It is written before the command runs. */
  "action.clicked": { extension: string; action: string; label: string };
}

export type CoveyEventKind = keyof EventDataMap;

/** The kinds covey emits, as a list, for a reader of the journal and for a test. */
export const COVEY_EVENT_KINDS: readonly CoveyEventKind[] = [
  "pr.opened", "pr.checks", "pr.ready", "pr.conflict", "pr.pushed", "pr.review", "pr.comment", "pr.merged", "pr.closed", "pr.mergeFailed",
  "review.signedOff", "review.changesRequested", "review.dropped", "watch.budgetSpent", "issue.taken", "timer.fired", "members.checkIn",
  "limit.hit", "limit.reset", "thread.done", "thread.failed", "thread.waiting", "thread.archived", "action.clicked",
];

/** One event, whatever its kind. */
export interface CoveyEventOf<K extends CoveyEventKind> {
  id: string;
  kind: K;
  /** An ISO time. */
  at: string;
  /** `covey` for every event of this version. A source of an extension names itself. */
  source: string;
  machine: string;
  /** The fleet of the machine, or null for the default one. */
  fleet: string | null;
  /** The `projectPool` key, or the project id for a project that has none. */
  project: string;
  thread: string;
  /** The events of one watch poll share one batch, and one batch is one turn. */
  batch: string;
  /** The id of the event whose action made this one, or null. */
  cause: string | null;
  links: EventLink[];
  data: EventDataMap[K];
}

export type CoveyEvent = { [K in CoveyEventKind]: CoveyEventOf<K> }[CoveyEventKind];

/**
 * An event that a source of an extension printed (#248, step 5). Its `kind` is
 * `<extension>.<kind>` and its `data` is whatever the source put there, after
 * covey checked its shape. It belongs to no thread, so `thread` is empty.
 */
export interface SourceEvent {
  id: string;
  kind: string;
  at: string;
  /** The name of the extension whose source printed it. */
  source: string;
  machine: string;
  fleet: string | null;
  project: string;
  thread: string;
  batch: string;
  cause: string | null;
  links: EventLink[];
  data: Record<string, unknown>;
  /** The key the source gave: one key is one event, on the owner machine, for good. */
  key?: string;
  /** The id of the source, in the manifest of the extension. */
  sourceId?: string;
}

/** Whatever the journal holds: an event of covey's own, or one that a source printed. */
export type JournalEvent = CoveyEvent | SourceEvent;

/** What a rule table did about one event: one entry for each action that was planned. */
export interface EventActionRecord {
  rule: string;
  action: string;
  /** `started` is an action that a restart cut short once the daemon starts again. */
  state: "started" | "done" | "skipped" | "failed" | "interrupted";
  /** The reason, in one sentence. */
  detail: string | null;
  at: string;
}

/** A row of the journal. */
export interface JournalEntry {
  event: JournalEvent;
  actions: EventActionRecord[];
}

/** What `covey events` asks for. Every field narrows the answer. */
export interface EventsQuery {
  thread?: string;
  kind?: string;
  batch?: string;
  /** The newest rows first, at most this many. */
  limit?: number;
  /** Only rows after this time. */
  since?: string;
}
