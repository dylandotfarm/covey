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
import type { CoveyEvent, CoveyEventKind } from "@covey/protocol";

/** The built-in actions. `merge` decides and the rest act. */
export type ActionName = "turn" | "note" | "archive" | "review" | "merge";

export interface Rule {
  id: string;
  on: CoveyEventKind | CoveyEventKind[];
  /** Exact values of fields of `data`. There is no expression language. */
  match?: Record<string, string | number | boolean | null>;
  do: ActionName[];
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
  { id: "opened.review", on: "pr.opened", do: ["review"] },
  { id: "issue.note", on: "issue.taken", do: ["note"] },
  { id: "limit.note", on: "limit.hit", do: ["note"] },
  { id: "limit.turn", on: "limit.reset", do: ["turn"] },
  { id: "timer.turn", on: "timer.fired", do: ["turn"] },
  { id: "signedoff.note", on: "review.signedOff", do: ["note", "archive"] },
  { id: "changes.note", on: "review.changesRequested", do: ["note"] },
  { id: "dropped.turn", on: "review.dropped", match: { watching: true }, do: ["turn"] },
  { id: "dropped.note", on: "review.dropped", match: { watching: false }, do: ["note"] },
  // A reviewer whose budget is spent ends there: the author is told by
  // `review.dropped`, and the batch makes no turn for the reviewer.
  { id: "budget.reviewer", on: "watch.budgetSpent", match: { role: "reviewer" }, do: ["note"], exclusive: true },
  { id: "budget.note", on: "watch.budgetSpent", match: { role: "author" }, do: ["note"] },
  // The merge archives the thread and writes one note, which carries the rest
  // of the batch. `archiveOnMerge` switches this rule off, and then the news
  // of the merge is a turn like any other.
  { id: "merged.archive", on: "pr.merged", do: ["note", "archive"], exclusive: true },
  // One batch is one turn, whichever of its events matched.
  { id: "news.turn", on: ["pr.checks", "pr.conflict", "pr.pushed", "pr.review", "pr.comment", "pr.merged", "pr.closed", "pr.mergeFailed"], do: ["turn"] },
  // A closed pull request ends a reviewer the way a merge does. Only a close:
  // the author may reopen it.
  { id: "reviewer.closed.archive", on: "pr.closed", match: { role: "reviewer" }, do: ["archive"] },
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
export function matches(rule: Rule, ev: CoveyEvent): boolean {
  if (rule.off) return false;
  const kinds = Array.isArray(rule.on) ? rule.on : [rule.on];
  if (!kinds.includes(ev.kind)) return false;
  const data = ev.data as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(rule.match ?? {})) if (data[k] !== v) return false;
  return true;
}

/** One planned act: the rule, the action, and the events of the batch that matched. */
export interface PlannedAction {
  rule: string;
  action: ActionName;
  events: CoveyEvent[];
}

/** `merge` decides, so it runs before the settle step; every other action runs after. */
export function phaseOf(action: ActionName): 0 | 1 {
  return action === "merge" ? 0 : 1;
}

/**
 * The actions a batch calls for, in the order they run: decisions first, then
 * the table's order. `ran` holds the `rule/action` pairs that already ran, so
 * the plan can be made again after an action adds events to the batch.
 */
export function planBatch(rules: readonly Rule[], batch: readonly CoveyEvent[], ran: ReadonlySet<string>): PlannedAction[] {
  const hits = rules.map((rule) => ({ rule, events: batch.filter((e) => matches(rule, e)) })).filter((h) => h.events.length > 0);
  const exclusive = hits.some((h) => h.rule.exclusive);
  const planned: PlannedAction[] = [];
  for (const h of hits) {
    for (const action of h.rule.do) {
      const key = `${h.rule.id}/${action}`;
      if (ran.has(key)) continue;
      // An exclusive match drops what is yet to run in rules that are not exclusive.
      if (exclusive && !h.rule.exclusive) continue;
      planned.push({ rule: h.rule.id, action, events: h.events });
    }
  }
  // `sort` is stable, so the table's order holds inside a phase.
  return planned.sort((a, b) => phaseOf(a.action) - phaseOf(b.action));
}
