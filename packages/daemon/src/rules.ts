/**
 * The rule table (#251, step 3): what covey does when an event occurs.
 *
 * A rule has an id, the events it matches, and a list of actions. This step
 * holds one table, in code, and it is today's behaviour: a reader who changes
 * nothing sees nothing change. Rules in config come later and read this same
 * shape. Everything here is pure, so a test proves each rule with no daemon.
 *
 * A rule chooses *whether* an act occurs. It never chooses *how safe* the act
 * is: the budget, the busy session, the signature and the rest stay inside the
 * action (`eventActions.ts`).
 */
import type { CoveyEventKind, JournalEvent } from "@covey/protocol";
import { isSourceKind } from "./sourceConfig.js";

/** The built-in actions. `merge` decides and the rest act. */
export type ActionName = "turn" | "note" | "archive" | "review" | "merge";
export const ACTION_NAMES: readonly ActionName[] = ["turn", "note", "archive", "review", "merge"];

/**
 * The `run` action (#251, step 4): one command of an extension. The program
 * and its arguments are a list, and covey never joins them into a string for
 * a shell. An argument that starts `./` names a file of the extension.
 */
export interface RunAction {
  run: string[];
  timeoutMs?: number;
  /**
   * A run that may take its event out of the batch (#313). The batch waits
   * for it, it runs before every other action, and its last line of output
   * says whether it handled the event. A handled event takes no more actions.
   */
  handles?: boolean;
  /**
   * A `handles` run that works in the thread's worktree. Covey starts it only
   * on an idle thread, holds the thread while it runs, and does the push.
   */
  worktree?: boolean;
}

/**
 * The `newThread` action (#248, step 5): a thread in a named project, with
 * the brief from `data.brief` of the event. There are no templates. `project`
 * is the id, the title or the pool key (`owner/repo`) of a project on the
 * machine that runs the action, and `machine` names that machine when the
 * reader wants the rule to say so.
 */
export interface NewThreadAction { newThread: { project: string; machine?: string } }

/**
 * The `refresh` action (#249): run one panel of the rule's own extension now,
 * and not at its next interval. It runs on the machine that owns the panel and
 * says so on any other. A rule never names another extension's panel.
 */
export interface RefreshAction { refresh: string }

/** What a rule does: a built-in action by name, a command, a new thread, or a panel refreshed. */
export type RuleAction = ActionName | RunAction | NewThreadAction | RefreshAction;

/** An action that is not a built-in name. */
export const isRun = (a: RuleAction): a is RunAction => typeof a === "object" && "run" in a;
export const isNewThread = (a: RuleAction): a is NewThreadAction => typeof a === "object" && "newThread" in a;
export const isRefresh = (a: RuleAction): a is RefreshAction => typeof a === "object" && "refresh" in a;

/** Where a rule from config came from: the extension, and the hash its files had when it was read. */
export interface RuleSource { extension: string; hash: string; rank: 1 | 2 | 3 }

export interface Rule {
  id: string;
  /** A kind of covey's, or `<extension>.<kind>` of a source (#248, step 5). */
  on: CoveyEventKind | string | (CoveyEventKind | string)[];
  /** Exact values of fields of `data`. There is no expression language. */
  match?: Record<string, string | number | boolean | null>;
  do: RuleAction[];
  /**
   * When this rule matches a batch, the actions of rules that are not
   * exclusive and have not run yet are dropped. A merge that archives the
   * thread is the case: the note carries the rest of the batch, so no turn
   * follows it.
   */
  exclusive?: boolean;
  off?: boolean;
  /** Why a reader may not switch this rule off, when they may not. */
  locked?: string;
  /** Set on a rule that an extension wrote. The default table has none. */
  source?: RuleSource;
}

/**
 * Today's behaviour as a table. The order is the order actions run in, so a
 * rule that decides comes before the rule that acts on the decision.
 */
export const DEFAULT_RULES: readonly Rule[] = [
  // `auto` merges only what `mergeReadiness` calls ready. The merge action keeps
  // the rest: no work in the batch, one try for each head, never under a turn.
  { id: "ready.merge", on: "pr.ready", match: { policy: "auto" }, do: ["merge"] },
  // A pull request that opened gets its reviewers.
  { id: "opened.review", on: "pr.opened", do: ["review"], locked: "it starts the reviewers of every pull request" },
  { id: "issue.note", on: "issue.taken", do: ["note"] },
  { id: "limit.note", on: "limit.hit", do: ["note"] },
  { id: "limit.turn", on: "limit.reset", do: ["turn"] },
  { id: "timer.turn", on: "timer.fired", do: ["turn"] },
  // A supervisor hears how the threads it spawned are doing.
  { id: "checkin.turn", on: "members.checkIn", do: ["turn"] },
  { id: "signedoff.note", on: "review.signedOff", do: ["note", "archive"], locked: "it ends a review that signed off" },
  { id: "changes.note", on: "review.changesRequested", do: ["note"] },
  { id: "dropped.turn", on: "review.dropped", match: { watching: true }, do: ["turn"], locked: "it tells the author that a review ended with no verdict" },
  { id: "dropped.note", on: "review.dropped", match: { watching: false }, do: ["note"], locked: "it tells the reader that a review ended with no verdict" },
  // A reviewer whose budget is spent ends there: the author is told by
  // `review.dropped`, and the batch makes no turn for the reviewer.
  { id: "budget.reviewer", on: "watch.budgetSpent", match: { role: "reviewer" }, do: ["note"], exclusive: true, locked: "it ends a review that is out of rounds without a turn" },
  { id: "budget.note", on: "watch.budgetSpent", match: { role: "author" }, do: ["note"] },
  // The merge archives the thread and writes one note, which carries the rest
  // of the batch. `archiveOnMerge` switches this rule off, and then the news
  // of the merge is a turn like any other.
  { id: "merged.archive", on: "pr.merged", do: ["note", "archive"], exclusive: true },
  // One batch is one turn, whichever of its events matched.
  { id: "news.turn", on: ["pr.checks", "pr.conflict", "pr.review", "pr.comment", "pr.merged", "pr.closed", "pr.mergeFailed"], do: ["turn"] },
  // A reviewer hears a push and reads the change again. Without this turn the
  // reviewer never reads it and the author waits for ever. It is the one turn
  // of the table that a reader may not switch off.
  { id: "reviewer.pushed.turn", on: "pr.pushed", match: { role: "reviewer" }, do: ["turn"], locked: "a reviewer reads a push only through this turn, and the author waits for ever without it" },
  // A closed pull request ends a reviewer the way a merge does. Only a close:
  // the author may reopen it.
  { id: "reviewer.closed.archive", on: "pr.closed", match: { role: "reviewer" }, do: ["archive"], locked: "it ends a review of a pull request that closed" },
];

/** What the machine's settings change in the table. */
export interface RuleSettings {
  archiveOnMerge?: boolean | null;
}

/** The table in force: the default rules, with the machine's settings read in. */
export function rulesFor(settings: RuleSettings, table: readonly Rule[] = DEFAULT_RULES): Rule[] {
  return table.map((r) => (r.id === "merged.archive" && settings.archiveOnMerge === false ? { ...r, off: true } : r));
}

/** True when the rule matches this one event. */
export function matches(rule: Rule, ev: JournalEvent): boolean {
  if (rule.off) return false;
  const kinds = Array.isArray(rule.on) ? rule.on : [rule.on];
  if (!kinds.includes(ev.kind)) return false;
  // An event a source printed is never one of covey's own kinds, whatever its extension is called.
  if ("sourceId" in ev && ev.sourceId && !isSourceKind(ev.kind)) return false;
  const data = ev.data as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(rule.match ?? {})) if (data[k] !== v) return false;
  return true;
}

/** One planned act: the rule, the action, and the events of the batch that matched. */
export interface PlannedAction {
  rule: string;
  action: ActionName | "run" | "newThread" | "refresh";
  /** What `ran` remembers: `rule/action`, or `rule/run:N` for the Nth action of a rule. */
  key: string;
  /** Every key this act stands for: a turn that joined two rules is both, and both are run once it has run. */
  keys: string[];
  /** What a reader is told: `turn`, or `run ./mail.py`. */
  label: string;
  events: JournalEvent[];
  run?: RunAction;
  newThread?: NewThreadAction["newThread"];
  /** The id of the panel a `refresh` runs. */
  refresh?: string;
  source?: RuleSource;
}

/** `merge` decides, so it runs before the settle step; every other action runs after. */
export function phaseOf(action: ActionName | "run" | "newThread" | "refresh"): 0 | 1 {
  return action === "merge" ? 0 : 1;
}

/**
 * Where a planned act runs: a `handles` run first of all, because it may take
 * events out of the batch (#313); then `merge`, which decides; then the rest.
 * The first two are the phase before the settle step.
 */
export function rankOf(p: Pick<PlannedAction, "action" | "run">): 0 | 1 | 2 {
  if (p.action === "run" && p.run?.handles) return 0;
  return p.action === "merge" ? 1 : 2;
}

/** The phase of a planned act: 0 before the settle step, 1 after it. */
export function planPhase(p: Pick<PlannedAction, "action" | "run">): 0 | 1 {
  return rankOf(p) === 2 ? 1 : 0;
}

/**
 * The actions a batch calls for, in the order they run: decisions first, then
 * the table's order. `ran` holds the `rule/action` pairs that already ran, so
 * the plan can be made again after an action adds events to the batch.
 */
export function planBatch(rules: readonly Rule[], batch: readonly JournalEvent[], ran: ReadonlySet<string>): PlannedAction[] {
  const hits = rules.map((rule) => ({ rule, events: batch.filter((e) => matches(rule, e)) })).filter((h) => h.events.length > 0);
  const exclusive = hits.some((h) => h.rule.exclusive);
  const planned: PlannedAction[] = [];
  for (const h of hits) {
    h.rule.do.forEach((act, i) => {
      const key = actionKey(h.rule.id, act, i);
      if (ran.has(key)) return;
      // An exclusive match drops what is yet to run in rules that are not exclusive.
      if (exclusive && !h.rule.exclusive) return;
      const from = h.rule.source ? { source: h.rule.source } : {};
      const p: PlannedAction = typeof act === "string"
        ? { rule: h.rule.id, action: act, key, keys: [key], label: act, events: h.events }
        : isRun(act)
          ? { rule: h.rule.id, action: "run", key, keys: [key], label: `run ${act.run.join(" ")}${act.handles ? ` (handles${act.worktree ? ", in the worktree" : ""})` : ""}`, events: h.events, run: act, ...from }
          : isRefresh(act)
            ? { rule: h.rule.id, action: "refresh", key, keys: [key], label: `refresh ${act.refresh}`, events: h.events, refresh: act.refresh, ...from }
            : { rule: h.rule.id, action: "newThread", key, keys: [key], label: `newThread ${act.newThread.project}`, events: h.events, newThread: act.newThread, ...from };
      // One batch is one turn, whichever rule asked: a second rule that wants
      // a turn adds its events to the first one's.
      const twin = p.action === "turn" ? planned.find((q) => q.action === "turn") : undefined;
      if (twin) { twin.events = [...twin.events, ...p.events.filter((e) => !twin.events.includes(e))]; twin.keys.push(key); }
      else planned.push(p);
    });
  }
  // `sort` is stable, so the table's order holds inside a phase.
  return planned.sort((a, b) => rankOf(a) - rankOf(b));
}

/** The name a planned act is journaled under and remembered by: a run has an index, because a rule may hold several. */
export function actionKey(rule: string, act: RuleAction, index: number): string {
  if (typeof act === "string") return `${rule}/${act}`;
  return isRun(act) ? `${rule}/run:${index}` : isRefresh(act) ? `${rule}/refresh:${index}` : `${rule}/newThread:${index}`;
}
