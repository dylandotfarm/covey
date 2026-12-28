/**
 * The built-in actions (#251, step 3): turn, note, archive, review and merge.
 *
 * Each one is thin on purpose. A rule says *whether* an act occurs, and the
 * action does it with every decision covey already made about that act left
 * inside: `turn` sends the text `describeNews` wrote, one turn for a batch;
 * `note` writes what `withoutReset` and the describers wrote; `archive` is
 * `archiveWhenIdle`, which waits for a busy session and stops for a message
 * nobody answered; `review` is `startReviewers`; `merge` runs only what the
 * decider found ready, never under a running turn.
 *
 * The decider hands in what the act needs, as `Shared`, beside the events.
 * That is how one batch of a poll makes one turn, and how a note carries the
 * facts the journal does not hold.
 */
import type { JournalEvent as CoveyEvent } from "@covey/protocol";
import type { ActionCall, ActionHandler, ActionOutcome } from "./events.js";
import type { ActionName } from "./rules.js";

/** One line for a thread's conversation. */
export interface NoteLine {
  thread?: string;
  tone: "info" | "warning";
  text: string;
}

/** A turn to send, as data, or the act itself when sending a message is not it. */
export type TurnPlan =
  | { thread: string; text: string; onError: (message: string) => string; by?: "checkIn" }
  | { run: () => Promise<void> }
  | null;

/** What a decider hands to the actions of its events. Every field is optional: the table decides which are read. */
export interface Shared {
  notes?: (ev: CoveyEvent) => NoteLine[];
  turn?: (call: ActionCall<Shared | undefined>) => TurnPlan;
  /** The thread to archive for an event. The event's own thread by default. */
  archive?: (ev: CoveyEvent) => string | null;
  merge?: (call: ActionCall<Shared | undefined>) => Promise<ActionOutcome>;
  review?: (call: ActionCall<Shared | undefined>) => Promise<ActionOutcome>;
  /** A line a `handles` run gave for the agent (#313), put under the heading of the batch's turn. */
  lead?: (text: string) => void;
}

/** What the engine lends the actions. Each one is an act covey already had. */
export interface ActionHost {
  note(thread: string, tone: "info" | "warning", text: string): void;
  archiveWhenIdle(thread: string): Promise<void>;
  sendTurn(thread: string, text: string, by?: "checkIn"): Promise<void>;
}

export function builtinActions(host: ActionHost): Record<ActionName, ActionHandler<Shared | undefined>> {
  return {
    note: ({ events, shared }) => {
      let wrote = 0;
      for (const ev of events) for (const n of shared?.notes?.(ev) ?? []) { host.note(n.thread ?? ev.thread, n.tone, n.text); wrote++; }
      if (wrote === 0) return { state: "skipped", detail: "the event carried no note" };
    },
    turn: async (call) => {
      const plan = call.shared?.turn?.(call) ?? null;
      if (!plan) return { state: "skipped", detail: "no turn to send" };
      if ("run" in plan) { await plan.run(); return; }
      try {
        await host.sendTurn(plan.thread, plan.text, plan.by);
      } catch (e: unknown) {
        // The decision stands; the reader is told the turn did not go.
        host.note(plan.thread, "warning", plan.onError(e instanceof Error ? e.message : String(e)));
        return { state: "failed", detail: e instanceof Error ? e.message : String(e) };
      }
    },
    archive: async ({ events, shared }) => {
      const ids = new Set(events.map((e) => shared?.archive?.(e) ?? e.thread).filter((x): x is string => !!x));
      if (ids.size === 0) return { state: "skipped", detail: "no thread to archive" };
      for (const id of ids) await host.archiveWhenIdle(id);
    },
    review: (call) => call.shared?.review?.(call) ?? { state: "skipped", detail: "no review to start" },
    merge: (call) => call.shared?.merge?.(call) ?? { state: "skipped", detail: "no merge to try" },
  };
}
