/**
 * What a composer says about a message on its way out (#335, #336).
 *
 * One rule for the TUI, the page and the phone: a send empties the composer
 * at once and puts the message in the transcript as a local message (below).
 * A send that fails keeps the text and the chips in that message, and one
 * short mark says so. A send that the composer refuses before anything goes,
 * as while a file uploads, keeps the draft, and one line says why. People read
 * the end of a line, so each line is short and the action comes last.
 *
 * The rule is here, and not in each client, because three copies of a sentence
 * drift (`hiddenPanel`'s lesson).
 */
import type { TimelineItem, UserMessageItem } from "@covey/protocol";
import type { TaggedAttachment } from "./attach.js";
import type { PastedText } from "./paste.js";

/** What the phone says when the reader sends while a file still uploads. */
export const UPLOAD_WAIT_LINE = "Sends when the upload ends.";

/** Why a send that waited for an upload did not go. */
export const UPLOAD_FAILED_REASON = "the file did not attach";

/** Why a send was refused while a file still uploads. */
export const UPLOADING_REASON = "a file is still uploading";

/**
 * Whether the daemon may have the message after all.
 *
 * A socket that closed after the send, or an answer that did not come in
 * time, says nothing about the message: the daemon may have it. "not
 * connected" and a refusal from the daemon say that it does not.
 */
export function sendUnsure(reason: string): boolean {
  return reason === "disconnected" || /timed out$/.test(reason);
}

/**
 * The one line a failed send leaves in the composer.
 *
 * An unsure failure does not say "not sent", because the message may be in the
 * conversation already, and a reader who sends it again gets it twice.
 */
export function unsentLine(reason: string): string {
  const why = reason.trim().replace(/[.\s]+$/, "") || "no answer";
  return sendUnsure(why)
    ? `Not confirmed: ${why}. Your message is still here.`
    : `Not sent: ${why}. Your message is still here.`;
}

// ---- the message in the transcript before the daemon has it ---------------
//
// A send empties the composer at once. The message goes into the transcript
// as a *local* message, marked while it is on its way, and the daemon's own
// item takes its place when it arrives. The daemon names that item
// `u:<turnId>`, so the swap is by id and never by text: no flicker, and no
// message twice. A send that fails stays in the transcript with a short mark.
// The reader can send it again, or take it back into the composer to edit.
// Nothing the reader wrote is lost, and a draft they started meanwhile is not
// touched.

/** Where a local message is. */
export type LocalState =
  /** On its way, and the daemon has not answered. */
  | "sending"
  /** The daemon has it, and its own item has not arrived yet. */
  | "sent"
  /** The daemon refused it, or the answer did not come. */
  | "failed"
  /** There was no connection. It goes when the machine connects again. */
  | "waiting";

/** A message the reader sent that the transcript holds before the daemon does. */
export interface LocalMessage {
  machine: string;
  threadId: string;
  /** The id the send carries. The daemon's item for it is `u:<turnId>`. */
  turnId: string;
  /** The draft as the reader sent it, chips and all. An edit gives this back. */
  draft: string;
  /** The text that goes over the wire, and that the transcript shows. */
  text: string;
  /** The files of the draft, with their bytes, so a retry sends them again. */
  attachments: TaggedAttachment[];
  /** The pastes the draft held as chips (the TUI's), so an edit gives them back. */
  pastes?: PastedText[];
  state: LocalState;
  /** Why the send failed, in the daemon's or the socket's words. */
  reason?: string;
  /** What the mark says while the message goes, when it says more than "sending…". */
  progress?: string;
  /** When the reader sent it, as an ISO string. */
  createdAt: string;
  /** When the daemon confirmed it, in ms. */
  sentAt?: number;
}

/**
 * How long a confirmed message waits for the daemon's own item.
 *
 * The item comes on the same socket and normally before the answer. A client
 * that does not watch the thread never gets it, and a `/clear` can take it
 * away, so the local copy goes after this time all the same.
 */
export const LOCAL_LINGER_MS = 10_000;

/** The mark of a message on its way. */
export const SENDING_MARK = "sending…";

/** The mark of a message that waits for the connection. */
export const WAITING_MARK = "Sends when connected";

/** The words for the gesture that retries: a tap on the phone, a click on the page and in the TUI. */
export type RetryVerb = "Tap" | "Click";

/**
 * The one short mark under a local message, or null for none.
 *
 * People read the end of a line, so the action is last. An unsure failure
 * says "Not confirmed", because the daemon may have the message, and a retry
 * may then send it twice.
 */
export function localMark(m: Pick<LocalMessage, "state" | "reason" | "progress">, verb: RetryVerb): string | null {
  switch (m.state) {
    case "sending": return m.progress ?? SENDING_MARK;
    case "sent": return null;
    case "waiting": return WAITING_MARK;
    case "failed": return `${sendUnsure(m.reason ?? "") ? "Not confirmed" : "Not sent"}. ${verb} to retry`;
  }
}

/**
 * The line a client shows once, in its usual place for a failure, when a
 * send fails. The mark in the transcript is short; this one says why.
 */
export function failedLine(reason: string): string {
  const why = reason.trim().replace(/[.\s]+$/, "") || "no answer";
  return sendUnsure(why) ? `Not confirmed: ${why}.` : `Not sent: ${why}.`;
}

/** A user message item with the state of a local send. */
export type LocalUserItem = UserMessageItem & { local: LocalState; reason?: string; progress?: string };

/** The mark under a local item: `localMark` of the message it paints. */
export function localItemMark(item: LocalUserItem, verb: RetryVerb): string | null {
  return localMark({ state: item.local, reason: item.reason, progress: item.progress }, verb);
}

/** Whether an item is a local message, and not the daemon's. */
export function isLocalItem(item: TimelineItem): item is LocalUserItem {
  return item.kind === "user" && "local" in item;
}

/**
 * The item a local message paints as.
 *
 * The id is the daemon's own (`u:<turnId>`), so a list keyed on item ids
 * moves from one to the other in place. It carries no attachments: their
 * bytes are not on the daemon yet, so no client can load them, and the tags
 * in the text already name them.
 */
export function localItem(m: LocalMessage, seq: number): LocalUserItem {
  return {
    id: `u:${m.turnId}`, threadId: m.threadId, turnId: m.turnId, seq,
    createdAt: m.createdAt, updatedAt: `${m.createdAt}#${m.state}${m.progress ?? ""}`,
    kind: "user", text: m.text, attachments: [], local: m.state,
    ...(m.reason ? { reason: m.reason } : {}), ...(m.progress ? { progress: m.progress } : {}),
  };
}

/**
 * The items of a thread with its local messages after them.
 *
 * `items` is in `seq` order. A local message whose item the daemon already
 * sent is left out, which is the swap, and so is a confirmed one older than
 * `LOCAL_LINGER_MS`. A local message always paints after the newest item, so
 * a failed one moves down while the agent writes. That is on purpose: it
 * keeps the failure in view, at the end, where the reader looks.
 */
export function withLocal(items: TimelineItem[], locals: readonly LocalMessage[], now = Date.now()): TimelineItem[] {
  if (locals.length === 0) return items;
  const ids = new Set(items.map((i) => i.id));
  let seq = items.length ? items[items.length - 1]!.seq : 0;
  const out = [...items];
  for (const m of locals) {
    if (ids.has(`u:${m.turnId}`)) continue;
    if (m.state === "sent" && now - (m.sentAt ?? now) > LOCAL_LINGER_MS) continue;
    out.push(localItem(m, (seq += 0.001)));
  }
  return out;
}

/**
 * The draft after an edit takes a failed message back.
 *
 * The failed text comes first, then a blank line, then what the reader typed
 * since. A draft that already starts with that text is left as it is.
 */
export function mergeDraft(back: string, now: string): string {
  if (!now.trim()) return back;
  if (now.startsWith(back)) return now;
  return `${back}\n\n${now}`;
}

/** One empty list, so a memo keyed on `of` sees no change for a thread with nothing. */
const NONE: readonly LocalMessage[] = Object.freeze([]);

function outboxKey(machine: string, threadId: string): string {
  return `${machine}\n${threadId}`;
}

/**
 * The local messages of every thread a client holds.
 *
 * One class for the three clients, so the TUI, the page and the phone keep
 * the same rules. `rev` moves on every change, for a memo that paints them.
 */
export class Outbox {
  private byThread = new Map<string, LocalMessage[]>();
  rev = 0;

  /** The local messages of one thread, in the order they were sent. */
  of(machine: string, threadId: string): readonly LocalMessage[] {
    return this.byThread.get(outboxKey(machine, threadId)) ?? NONE;
  }

  /** One local message, or undefined. */
  find(machine: string, threadId: string, turnId: string): LocalMessage | undefined {
    return this.of(machine, threadId).find((m) => m.turnId === turnId);
  }

  /** Put a message in the transcript, marked as on its way. */
  add(m: Omit<LocalMessage, "state" | "createdAt"> & { createdAt?: string }): LocalMessage {
    const msg: LocalMessage = { ...m, state: "sending", createdAt: m.createdAt ?? new Date().toISOString() };
    const k = outboxKey(m.machine, m.threadId);
    this.byThread.set(k, [...(this.byThread.get(k) ?? []), msg]);
    this.rev++;
    return msg;
  }

  /** Change one message. Each change is a new object, so a cache keyed on identity sees it. */
  update(machine: string, threadId: string, turnId: string, patch: Partial<LocalMessage>): LocalMessage | undefined {
    const k = outboxKey(machine, threadId);
    const list = this.byThread.get(k);
    const i = list?.findIndex((m) => m.turnId === turnId) ?? -1;
    if (!list || i < 0) return undefined;
    const next = { ...list[i]!, ...patch };
    this.byThread.set(k, list.map((m, j) => (j === i ? next : m)));
    this.rev++;
    return next;
  }

  /** Take one message out of the transcript. */
  remove(machine: string, threadId: string, turnId: string): LocalMessage | undefined {
    const k = outboxKey(machine, threadId);
    const list = this.byThread.get(k) ?? [];
    const m = list.find((x) => x.turnId === turnId);
    if (!m) return undefined;
    const rest = list.filter((x) => x !== m);
    if (rest.length) this.byThread.set(k, rest); else this.byThread.delete(k);
    this.rev++;
    return m;
  }

  /**
   * Drop what the transcript no longer needs: each message whose item the
   * daemon sent, and each confirmed one older than `LOCAL_LINGER_MS`.
   *
   * @returns true when something went.
   */
  settle(machine: string, threadId: string, has: (id: string) => boolean, now = Date.now()): boolean {
    const list = this.of(machine, threadId);
    const keep = list.filter((m) => !has(`u:${m.turnId}`) && !(m.state === "sent" && now - (m.sentAt ?? now) > LOCAL_LINGER_MS));
    if (keep.length === list.length) return false;
    const k = outboxKey(machine, threadId);
    if (keep.length) this.byThread.set(k, keep); else this.byThread.delete(k);
    this.rev++;
    return true;
  }

  /** The conversation was cleared: a confirmed message must not come back into it. */
  cleared(machine: string, threadId: string): void {
    for (const m of this.of(machine, threadId)) if (m.state === "sent") this.remove(machine, threadId, m.turnId);
  }

  /** The messages of one machine that wait for its connection. */
  waiting(machine: string): LocalMessage[] {
    const out: LocalMessage[] = [];
    for (const list of this.byThread.values()) for (const m of list) if (m.machine === machine && m.state === "waiting") out.push(m);
    return out;
  }

  /**
   * The conversation went on on another machine: its waiting messages go with
   * it, under new turn ids, ready to be sent there.
   */
  rehome(from: { machine: string; threadId: string }, to: { machine: string; threadId: string }, id: () => string): LocalMessage[] {
    const waiting = this.of(from.machine, from.threadId).filter((m) => m.state === "waiting");
    return waiting.map((m) => {
      this.remove(from.machine, from.threadId, m.turnId);
      const { state: _state, reason: _reason, progress: _progress, sentAt: _sentAt, ...rest } = m;
      return this.add({ ...rest, ...to, turnId: id() });
    });
  }

  /**
   * Send one message, and keep its state.
   *
   * `go` sends the command and throws when it cannot. "not connected" means
   * nothing went, so the message waits for the connection. Any other failure
   * leaves it failed, with the reason. A confirmed message stays as `sent`
   * until the daemon's item takes its place (`settle`).
   *
   * @returns null when the daemon has the message, or the reason it failed.
   */
  async deliver(m: LocalMessage, go: (m: LocalMessage) => Promise<unknown>, changed: () => void): Promise<string | null> {
    try {
      await go(m);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.update(m.machine, m.threadId, m.turnId, why === "not connected"
        ? { state: "waiting", reason: why, progress: undefined }
        : { state: "failed", reason: why, progress: undefined });
      changed();
      return why;
    }
    this.update(m.machine, m.threadId, m.turnId, { state: "sent", sentAt: Date.now(), progress: undefined });
    changed();
    return null;
  }

  /**
   * Make a failed or waiting message ready to go again, under a new turn id.
   *
   * A new id, because a message that was not confirmed may be on the daemon
   * already: under the old id the second send would replace its item and run
   * a second turn the reader cannot see.
   */
  again(machine: string, threadId: string, turnId: string, newTurnId: string): LocalMessage | undefined {
    const m = this.find(machine, threadId, turnId);
    if (!m || (m.state !== "failed" && m.state !== "waiting")) return undefined;
    return this.update(machine, threadId, turnId, { turnId: newTurnId, state: "sending", reason: undefined });
  }
}
