/**
 * What a thread says to a reader who is looking at something else.
 *
 * An agent works for minutes at a time and the reader is somewhere else for
 * most of it. So every client has a way of saying "this one is yours again":
 * the TUI rings the bell, raises a notice and marks the row, and the phone
 * posts a notification. The *words* differ and the rule must not, which is why
 * this file is here rather than in either of them — a thread the terminal calls
 * done and the phone says nothing about is one reader with two answers.
 *
 * It is a rule about a *change* and never about a state. A thread that wants an
 * approval has wanted one since the moment it asked; what is worth telling
 * somebody is that it started wanting one. So every answer here comes from two
 * threads, the one the client held and the one the daemon just sent, and a
 * client with nothing to compare against — a first snapshot, a reconnect — asks
 * nothing and says nothing.
 *
 * Pure and node-tested, like `timelineRows` and for the same reason.
 */
import { threadAwaitsSupervisor, threadIsFinished, threadOnLimit, threadOnTimer, type Thread } from "@covey/protocol";

/**
 * The mark a row carries once this has fired, and the three things a reader
 * can be told.
 *
 * `approval` covers a question as well. They are one state to a reader — the
 * thread stopped and only they can start it again — and the TUI has painted
 * them with one dot since #49. What differs is the sentence, which is `lead`.
 */
export type AttentionMark = "approval" | "done" | "error";

/** What one change is worth saying, and how loudly. */
export interface ThreadNews {
  /**
   * The mark the thread's row carries from now until the reader opens it, or
   * null for news that marks nothing.
   */
  mark: AttentionMark | null;
  /**
   * The start of a line, in covey's own voice: `done`, `failed`, `needs
   * approval`, `asks you something`, `under review`. A client writes
   * `${lead}: ${title}` and capitalises it if its own style does.
   */
  lead: string;
  /**
   * True when the reader is the only one who can carry this thread further.
   *
   * It is what earns the bell and the notification. News that is merely
   * progress — a turn that ended into a review covey is still running — is
   * worth a line and not an interruption.
   */
  wants: boolean;
}

/**
 * What the change from `prev` to `next` is worth telling a reader, or null.
 *
 * The order is the order of a reader's interest, not the order of a thread's
 * lifecycle: a thread that stopped to ask something says so even if its last
 * turn also ended, because the question is the part only they can clear.
 */
export function threadNews(prev: Thread, next: Thread): ThreadNews | null {
  // A thread that has been put away is not news. The merge archives a thread
  // the moment its last turn ends (`archiveOnMerge`), so without this the end
  // of covey's own loop rings a bell about a conversation no client is painting
  // any more.
  if (next.archivedAt) return null;

  const waiting = (t: Thread) => t.pendingApprovals > 0 || (t.status === "waiting" && !threadAwaitsSupervisor(t));
  const nowWaiting = waiting(next) && !waiting(prev);
  const turnEnded = prev.latestTurn?.state === "running" && next.latestTurn?.state === "completed";
  const nowError = prev.latestTurn?.state === "running" && next.latestTurn?.state === "error";
  // A turn that ended into a review has not finished the thread: covey's own
  // reviewers are still reading the change and the next turn comes from them.
  const nowDone = turnEnded && threadIsFinished(next);

  // A thread that looked at the threads it spawned, found them at work and said
  // so has no news. The daemon drops the mark when the reply asks something.
  const checkedIn = turnEnded && next.latestTurn?.by === "checkIn";

  if (nowWaiting) {
    // An approval is a tool call asking for permission; `waiting` with none is
    // the agent's own question. Both stop the thread dead and the reader wants
    // to know which, because one of them is answered with a word.
    return { mark: "approval", lead: next.pendingApprovals > 0 ? "needs approval" : "asks you something", wants: true };
  }
  if (nowError) {
    // A turn that stopped on the plan's usage limit is not a thread that
    // failed. Nothing is wrong with the work, covey holds it and sends it
    // again when the limit resets, and the reader has nothing to do — so it
    // is a line and never a bell, which is the review's rule and the timer's.
    if (threadOnLimit(next)) return { mark: null, lead: "waiting on the usage limit", wants: false };
    return { mark: "error", lead: "failed", wants: true };
  }
  // Covey said it would come back to this thread and it has, with nothing it
  // could send: the wait fired and the turn it held could not be repeated.
  // That is the one moment a held thread becomes the reader's again, and no
  // turn changes state at it — the turn failed hours earlier and the rule
  // above has long since passed — so without this the thread goes quiet for
  // good, under a note that told the reader nothing was needed from them.
  if (next.usageLimit?.firedAt && next.status === "error" && prev.status !== "error") {
    return { mark: "error", lead: "failed", wants: true };
  }
  if (checkedIn) return null;
  if (nowDone) return { mark: "done", lead: "done", wants: true };
  // Nothing for the reader to do, and silence would be worse: a background
  // thread that stops with no word reads as stalled. So the review is reported
  // and marks nothing — the mark means "yours again", and it is not.
  //
  // A timer is the same case under another name: the thread ended its
  // turn on purpose with work running somewhere else, and covey holds the only
  // thing that will wake it. It earns no bell and no notification for exactly
  // the review's reason — there is nothing the reader has to do — and it is
  // named rather than passed over, because "under review" about a thread with
  // no pull request is covey saying a thing that is not true.
  if (turnEnded) return { mark: null, lead: threadOnTimer(next) ? "waiting on a timer" : "under review", wants: false };
  return null;
}
