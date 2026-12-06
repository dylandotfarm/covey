/**
 * The event bus (#251, step 3): one place where a decision becomes an event,
 * the event is written down, and the rule table says what follows.
 *
 * Three rules hold it, and each is the design's:
 *
 *  - **The journal comes first.** Every event of a batch is written to the
 *    `events` table before any action runs, and each action is recorded as
 *    `started` before it starts and with its result after. A daemon that stops
 *    in the middle leaves `started`, and the next start marks it `interrupted`.
 *    Covey never runs an action again after a restart.
 *  - **A failed action undoes nothing.** The decision stands, the next action
 *    runs, and the reason goes in a note that names the action (#132).
 *  - **A chain stops at a depth of three.** An event that an action made has
 *    the id of the event whose action made it in `cause`. At the third link
 *    the event is journaled and its actions do not run, and a note names the
 *    rules that would have.
 *
 * `emit` never waits unless an action does, so an action that is plain
 * synchronous work (a note) is finished when `emit` returns. The callers that
 * were synchronous before this step stay so.
 *
 * A **background** action (`BusOptions.background`, the engine's `run`) is
 * never waited for (#300). A rule's command may run for ten minutes, and the
 * act that made the event — `covey pr open`, `covey review approve`, an
 * archive — must not wait that long. The bus writes it `started` in the
 * journal, starts it after the rest of the batch, and writes the result when
 * it ends. The background actions of one batch run one after another, in the
 * order of the plan. `idle` waits for all of them.
 */
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { CoveyEventKind, EventActionRecord, EventDataMap, EventLink, JournalEvent as CoveyEvent } from "@covey/protocol";
import type { Db } from "./db.js";
import { planBatch, planPhase, type ActionName, type PlannedAction, type Rule } from "./rules.js";

/** The name an action handler is found by: the built-in actions, `run` and `newThread`. */
export type HandlerName = ActionName | "run" | "newThread" | "refresh";

/** An event before the bus gives it an id, a time and a batch. */
export interface EventDraft<K extends CoveyEventKind = CoveyEventKind> {
  kind: K;
  thread: string;
  data: EventDataMap[K];
  links?: EventLink[];
  /** Set by the bus for an event an action made. A decider leaves it out. */
  cause?: string | null;
}

/**
 * An event a source printed, before the bus gives it an id and a batch. It
 * belongs to no thread: its rules are those of its extension's scope.
 */
export interface SourceDraft {
  kind: string;
  /** Always empty: a source event is made before any thread exists. */
  thread: "";
  data: Record<string, unknown>;
  links: EventLink[];
  /** The extension, the source and the key it printed. */
  source: string;
  sourceId: string;
  key: string;
  /** The `projectPool` key of the extension's scope, or empty for a wider scope. */
  project: string;
  cause?: string | null;
}

/** Make a draft with its `data` checked against its kind. */
export function draft<K extends CoveyEventKind>(kind: K, thread: string, data: EventDataMap[K], links: EventLink[] = []): EventDraft {
  return { kind, thread, data, links } as EventDraft;
}

/** What an action did. `emit` is the events it made: they join the batch with the action's event as cause. */
export interface ActionOutcome {
  state: "done" | "skipped" | "failed";
  detail?: string;
  emit?: EventDraft[];
  /**
   * The ids of the events this action handled (#313): a `handles` run said so.
   * Every later action of the batch leaves them out.
   */
  handled?: string[];
}

export interface ActionCall<S> {
  rule: string;
  action: HandlerName;
  /** The planned act, which holds a `run` action's command and where its rule came from. */
  planned: PlannedAction;
  /** The events of the batch that the rule matched. */
  events: CoveyEvent[];
  /** The whole batch so far, with what earlier actions added. */
  batch: CoveyEvent[];
  /** What the decider handed in beside the events: facts that are not for the journal. */
  shared: S;
}

export type ActionHandler<S = unknown> = (call: ActionCall<S>) => ActionOutcome | void | Promise<ActionOutcome | void>;

export interface BusOptions<S> {
  db: Db;
  now: () => number;
  /** The table in force for one thread: the rules of its project and fleet are in it. */
  rules: (thread: string, first: CoveyEvent) => readonly Rule[];
  handlers: Partial<Record<HandlerName, ActionHandler<S>>>;
  /** The actions that `emit` starts and does not wait for. Their result goes in the journal when they end. */
  background?: readonly HandlerName[];
  /** Where an event is from: this machine's id and fleet. */
  machine: () => { id: string; fleet: string | null };
  /** The `projectPool` key of the thread's project, or null for a thread that is gone. */
  project: (threadId: string) => string | null;
  /** A line in the thread's own conversation, for a failure or a stopped chain. */
  warn: (threadId: string, text: string, ev?: CoveyEvent) => void;
  /** Redacts every string of a value. The journal holds what a comment said. */
  redact: <T>(threadId: string, v: T) => T;
  log?: (msg: string) => void;
}

/**
 * The action that is running, so an event made inside it — an archive that
 * emits `thread.archived`, a nested `emit` — has that action's event as its
 * cause without every call between the two passing it down. `active` ends
 * when the action does: a callback that arrives later from a session an
 * action started is not caused by it, and saying so would be a guess.
 */
const running = new AsyncLocalStorage<{ cause: string; active: boolean }>();

/** A chain of events that cause one another stops here. */
export const MAX_CHAIN_DEPTH = 3;
/** How long a row of the journal is kept: the watch's own span. */
export const JOURNAL_KEEP_MS = 72 * 3_600_000;
/** And the most rows the journal holds, whatever their age. */
export const JOURNAL_CAP = 20_000;
const PRUNE_EVERY_MS = 60_000;

export interface EmitOptions<S> {
  shared?: S;
  /**
   * Runs once, after the actions that decide (`merge`) and before the actions
   * that act. The decider finishes its work here, with the whole batch in
   * hand, and may add events — the budget is one.
   */
  settle?: (batch: CoveyEvent[], shared: S) => EventDraft[] | void;
  /**
   * Told when an action handles events of the batch (#313), before the next
   * action runs. A decider that holds facts beside the events (the poll's
   * findings) takes the handled ones out of those facts here.
   */
  onHandled?: (events: CoveyEvent[], batch: CoveyEvent[]) => void;
}

/** The state of one `emit`. */
interface Run<S> {
  batchId: string;
  batch: CoveyEvent[];
  records: Map<string, EventActionRecord[]>;
  ran: Set<string>;
  stopped: Set<string>;
  shared: S;
  /** The background actions of this batch, one after another. */
  tail: Promise<void> | null;
  /** The events a `handles` run handled, and the rule that did (#313). */
  handled: Map<string, string>;
  /** `<key>/<event>`: the skips the journal already holds for a handled event. */
  skipped: Set<string>;
  onHandled?: (events: CoveyEvent[], batch: CoveyEvent[]) => void;
}

export class EventBus<S = undefined> {
  private lastPrune = 0;
  /** The batches whose background actions have not ended yet. */
  private pending = new Set<Promise<void>>();

  constructor(private o: BusOptions<S>) {}

  /** Write down what a restart cut short, and trim the journal. Call once at start. */
  start(): void {
    const cut = this.o.db.interruptEventActions(new Date(this.o.now()).toISOString());
    if (cut.rows) this.o.log?.(`events: ${cut.rows} row${cut.rows === 1 ? "" : "s"} had an action that a restart cut short`);
    // A command may have run in part. Covey never runs it again, and says so.
    for (const c of cut.runs) this.o.warn(c.thread, `The daemon restarted while the rule ${c.rule} was running ${c.action} after ${c.kind}. Covey does not run it again: it may have run in part, and a person has to look.`);
    this.prune(true);
  }

  /**
   * Journal the drafts as one batch, then run what the rules call for.
   * Returns every event of the batch, with the ones the actions added.
   *
   * This is not an `async` function on purpose: an `await` of a value that is
   * ready still waits a turn of the event loop, and a caller that was
   * synchronous before this step (`armUsageLimit`) must stay so.
   */
  emit(drafts: (EventDraft | SourceDraft)[], opts: EmitOptions<S> = {}): Promise<CoveyEvent[]> {
    const c: Run<S> = { batchId: randomUUID(), batch: [], records: new Map(), ran: new Set(), stopped: new Set(), shared: opts.shared as S, tail: null, handled: new Map(), skipped: new Set(), onHandled: opts.onHandled };
    this.journal(drafts, c);
    if (c.batch.length === 0) return Promise.resolve(c.batch);
    const finish = () => { this.prune(false); return c.batch; };
    const second = () => {
      if (opts.settle) {
        const more = opts.settle(c.batch, c.shared);
        if (more?.length) this.journal(more, c);
      }
      return this.drive(c, 1);
    };
    try {
      const first = this.drive(c, 0);
      const rest = first instanceof Promise ? first.then(second) : second();
      return rest instanceof Promise ? rest.then(finish) : Promise.resolve(finish());
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** Wait until every background action that has started has ended, also one that started while this waits. */
  async idle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  /** Run the planned actions of one phase, one at a time, planning again after each. */
  private drive(c: Run<S>, phase: 0 | 1): void | Promise<void> {
    for (;;) {
      const next = this.nextAction(c, phase);
      if (!next) return;
      for (const k of next.keys) c.ran.add(k);
      const out = this.run(next, c);
      const added = (o: ActionOutcome) => {
        if (o.handled?.length) this.markHandled(c, next, o.handled);
        if (o.emit?.length) this.journal(o.emit.map((d) => ({ ...d, cause: d.cause ?? next.events[0]!.id })), c);
      };
      if (out instanceof Promise) return out.then((o) => { added(o); return this.drive(c, phase); });
      added(out);
    }
  }

  /** The first action of the plan that may run, or null. Events past the depth limit are named once and skipped. */
  private nextAction(c: Run<S>, phase: 0 | 1): PlannedAction | null {
    const plan = planBatch(this.o.rules(c.batch[0]!.thread, c.batch[0]!), c.batch, c.ran);
    for (const p of plan) {
      if (planPhase(p) !== phase) continue;
      const live = p.events.filter((e) => !this.tooDeep(e, c.stopped, p) && !this.skipHandled(c, p, e));
      if (live.length === 0) { for (const k of p.keys) c.ran.add(k); continue; }
      return { ...p, events: live };
    }
    return null;
  }

  /** Record the events a `handles` run handled, and tell the decider. */
  private markHandled(c: Run<S>, by: PlannedAction, ids: string[]): void {
    const events = c.batch.filter((e) => ids.includes(e.id) && !c.handled.has(e.id));
    for (const e of events) c.handled.set(e.id, by.rule);
    if (events.length) c.onHandled?.(events, c.batch);
  }

  /**
   * True when a `handles` run handled this event. The journal row of the
   * event then says, once for each action, that the action left it out.
   */
  private skipHandled(c: Run<S>, p: PlannedAction, e: CoveyEvent): boolean {
    const by = c.handled.get(e.id);
    if (!by) return false;
    const mark = `${p.key}/${e.id}`;
    if (!c.skipped.has(mark)) {
      c.skipped.add(mark);
      const list = c.records.get(e.id) ?? [];
      list.push({ rule: p.rule, action: p.label, state: "skipped", detail: `handled by ${by}`, at: new Date(this.o.now()).toISOString() });
      c.records.set(e.id, list);
      this.o.db.setEventActions(e.id, list);
    }
    return true;
  }

  private tooDeep(e: CoveyEvent, stopped: Set<string>, p: PlannedAction): boolean {
    if (this.depth(e) < MAX_CHAIN_DEPTH) return false;
    if (!stopped.has(`${e.id}/${p.rule}`)) {
      stopped.add(`${e.id}/${p.rule}`);
      const text = `Covey stopped a chain of events at a depth of ${MAX_CHAIN_DEPTH}: ${e.kind} was caused by ${MAX_CHAIN_DEPTH} events before it, so the rule ${p.rule} did not run ${p.label}.`;
      this.o.warn(e.thread, text, e);
      this.o.log?.(`events: ${text}`);
    }
    return true;
  }

  /** How many causes lie behind this event. */
  private depth(e: CoveyEvent): number {
    let n = 0;
    let cause = e.cause;
    while (cause && n <= MAX_CHAIN_DEPTH) { n++; cause = this.o.db.getEvent(cause)?.event.cause ?? null; }
    return n;
  }

  private ambientCause(): string | null {
    const a = running.getStore();
    return a?.active ? a.cause : null;
  }

  private journal(drafts: (EventDraft | SourceDraft)[], c: Run<S>): void {
    const at = new Date(this.o.now()).toISOString();
    const where = this.o.machine();
    for (const d of drafts) {
      const from = "sourceId" in d ? { source: d.source, sourceId: d.sourceId, key: d.key } : { source: "covey" };
      const e = this.o.redact(d.thread, {
        id: randomUUID(), kind: d.kind, at, ...from, machine: where.id, fleet: where.fleet,
        project: "sourceId" in d ? d.project : this.o.project(d.thread) ?? "", thread: d.thread, batch: c.batchId, cause: d.cause ?? this.ambientCause(), links: d.links ?? [], data: d.data,
      } as unknown as CoveyEvent);
      this.o.db.insertEvent(e, []);
      c.batch.push(e);
      c.records.set(e.id, []);
    }
  }

  private run(p: PlannedAction, c: Run<S>): ActionOutcome | Promise<ActionOutcome> {
    const record = (state: EventActionRecord["state"], detail: string | null): EventActionRecord => ({ rule: p.rule, action: p.label, state, detail, at: new Date(this.o.now()).toISOString() });
    // `replace` is the `started` row this action wrote. A background action
    // ends after later actions wrote rows of their own, so it is found by
    // identity and never taken as the last row.
    const write = (r: EventActionRecord, replace?: EventActionRecord) => {
      for (const e of p.events) {
        const list = c.records.get(e.id) ?? [];
        const at = replace ? list.indexOf(replace) : -1;
        if (at >= 0) list[at] = r;
        else list.push(r);
        c.records.set(e.id, list);
        this.o.db.setEventActions(e.id, list);
      }
    };
    const handler = this.o.handlers[p.action];
    if (!handler) { write(record("skipped", `no handler for ${p.action}`)); return { state: "skipped" }; }
    const started = record("started", null);
    write(started);
    const settle = (out: ActionOutcome | void): ActionOutcome => {
      const o = out ?? { state: "done" as const };
      write(record(o.state, o.detail ?? null), started);
      return o;
    };
    const fail = (e: unknown): ActionOutcome => {
      const reason = e instanceof Error ? e.message : String(e);
      write(record("failed", reason), started);
      this.o.warn(p.events[0]!.thread, `Covey could not run ${p.label} for the rule ${p.rule} after ${p.events[0]!.kind}: ${reason}. What covey decided stands.`, p.events[0]);
      return { state: "failed", detail: reason };
    };
    const scope = { cause: p.events[0]!.id, active: true };
    const call = () => running.run(scope, () => handler({ rule: p.rule, action: p.action, planned: p, events: p.events, batch: c.batch, shared: c.shared }));
    // A `handles` run is waited for: what it says decides the rest of the batch (#313).
    if (this.o.background?.includes(p.action) && !p.run?.handles) {
      this.later(c, async () => {
        try { settle(await call()); } catch (e) { fail(e); } finally { scope.active = false; }
      });
      // The row says `started` until the command ends. Nothing of the batch waits for it.
      return { state: "done" };
    }
    try {
      const out = call();
      if (!(out instanceof Promise)) { scope.active = false; return settle(out); }
      return out.then((o) => { scope.active = false; return settle(o); }, (e) => { scope.active = false; return fail(e); });
    } catch (e) {
      scope.active = false;
      return fail(e);
    }
  }

  /**
   * Start a background action after the ones of its batch that came before
   * it. It starts on a later turn of the event loop, so the act that made the
   * event finishes first. The events it emits are not journaled: no
   * background handler emits any.
   */
  private later(c: Run<S>, go: () => Promise<void>): void {
    // Nothing waits for this promise, so it must never reject: an unhandled
    // rejection stops the daemon. A journal write that fails, as at shutdown
    // with the database closed, goes to the log.
    const tail = (c.tail ?? new Promise<void>((r) => setImmediate(r))).then(go).catch((e: unknown) => {
      this.o.log?.(`events: a background action of batch ${c.batchId} could not record its result: ${e instanceof Error ? e.message : String(e)}`);
    });
    c.tail = tail;
    this.pending.add(tail);
    void tail.finally(() => this.pending.delete(tail));
  }

  private prune(force: boolean): void {
    const now = this.o.now();
    if (!force && now - this.lastPrune < PRUNE_EVERY_MS) return;
    this.lastPrune = now;
    this.o.db.pruneEvents(new Date(now - JOURNAL_KEEP_MS).toISOString(), JOURNAL_CAP);
  }
}
