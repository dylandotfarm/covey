/**
 * What an approval and a `covey ask:` turn say to the reader (#331).
 *
 * The reader hears why in the conversation, before the prompt: the agent says
 * which work waits, what it wants to do, and "is that ok?", and runs the
 * command only after the answer (the daemon holds that rule). So the prompt is
 * one plain line and y or n, with the details folded. A `covey ask:` turn is
 * input for the supervising agent and not a question for the reader, so it
 * folds to one line.
 *
 * Pure, and read by the TUI, the page and the phone, so the three clients say
 * the same words. Node tests it.
 */
import type { ApprovalItem, TimelineItem } from "@covey/protocol";
import { NOTE_LEAD } from "./timeline.js";

/** A question covey asks itself, as the prompt paints it: one line, and the rest folded. */
export interface ApprovalFold {
  /** The one line in plain words, as a question. */
  line: string;
  /** What the act does in full, then the raw command. A client shows it only when the reader opens it. */
  details: string;
}

/**
 * A question covey asks itself (`covey admin`) is one plain line and y or n
 * (#331). The reader heard why in the conversation before it, so the prompt
 * says what and nothing more; the full effect and the raw command fold under
 * it. Null for a tool approval of a session, which a client paints as before.
 */
export function approvalFold(item: ApprovalItem): ApprovalFold | null {
  if (item.toolName !== "covey admin") return null;
  const line = item.summary.trim().replace(/[.?]$/, "");
  const raw = JSON.stringify(item.input, null, 1) ?? "";
  return { line: `${line}?`, details: [item.details?.trim(), raw].filter(Boolean).join("\n\n") };
}

/** The start of every turn that a spawned thread's request sends its supervisor. */
export const ASK_PREFIX = "covey ask:";

/**
 * The one line a `covey ask:` turn folds to, or null when the item is not one.
 *
 * The turn is covey's words to the supervising agent: which thread asks, its
 * question or the tool it wants, and the command to answer. Painted whole, its
 * list of choices reads as a question to the reader, who cannot answer it
 * there. So it folds to who asks and the first words of what.
 */
export function askTurnLead(item: TimelineItem): string | null {
  if (item.kind !== "user" || item.system !== true || !item.text.startsWith(ASK_PREFIX)) return null;
  const lines = item.text.split("\n");
  // The first sentence only: a reminder goes on to say how to read it again.
  const first = lines[0]!.slice(ASK_PREFIX.length).trim().split(/(?<=\.)\s/)[0]!;
  const who = first.replace(/, which you spawned, /, " ").replace(/\.$/, "");
  const question = lines.find((l) => /^1\. /.test(l))?.slice(3) ?? lines.find((l) => l.startsWith("What: "))?.slice(6);
  const lead = question ? `${who.replace(/ and waits( for the answer)?$/, "")}: ${question.trim()}` : who;
  return lead.length <= NOTE_LEAD + 20 ? lead : `${lead.slice(0, NOTE_LEAD + 19).trimEnd()}…`;
}

/** The start of every turn that tells a supervisor how the threads it spawned are doing. */
export const CHECK_IN_PREFIX = "covey check-in:";

/**
 * A turn covey sent a supervisor, as the one line it folds to: `name` is the
 * label a client paints, and `lead` the rest. Null for any other item. The
 * first line of a check-in is written to be that line.
 */
export function supervisorTurn(item: TimelineItem): { name: string; lead: string } | null {
  const ask = askTurnLead(item);
  if (ask !== null) return { name: "covey ask", lead: ask };
  if (item.kind !== "user" || item.system !== true || !item.text.startsWith(CHECK_IN_PREFIX)) return null;
  return { name: "covey check-in", lead: item.text.split("\n")[0]!.slice(CHECK_IN_PREFIX.length).trim().replace(/\.$/, "") };
}
