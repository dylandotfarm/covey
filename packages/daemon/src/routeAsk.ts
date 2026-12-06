/**
 * A question of a spawned thread goes to the thread that spawned it (#54).
 *
 * This file holds the decisions and the words. It is pure, so a test proves
 * each rule without a daemon. The engine does the acts: it writes the route on
 * the item, sends the turn and escalates.
 */
import type { ApprovalItem, AskRoute, QuestionItem, Thread } from "@covey/protocol";

/**
 * How long a supervisor has to answer before covey reminds it (#310). There is
 * one reminder, and no time limit after it: the reader's rule is that a person
 * who does not use the member thread gets no question box out of the blue, so
 * a silence never moves the request to the reader. Only a supervisor that is
 * gone does (`supervisorOf`, `Engine.fireRoutes`).
 */
export const ROUTE_REMIND_MS = 10 * 60_000;

export type AskItem = ApprovalItem | QuestionItem;

/**
 * The thread that supervises `t`, or why none does. A reviewer is left out:
 * its author is not its supervisor, and the author cannot judge a review.
 */
export function supervisorOf(t: Thread | null, lookup: (id: string) => Thread | null): { to: string } | { none: string } {
  const parent = t?.origin?.parentThreadId;
  if (!t || !parent) return { none: "no supervisor" };
  if (t.reviewOf) return { none: "a reviewer has no supervisor" };
  const p = lookup(parent);
  if (!p) return { none: "its supervisor is not on this machine" };
  if (p.archivedAt) return { none: "its supervisor is archived" };
  if (p.movedTo) return { none: "its supervisor moved to another machine" };
  return { to: parent };
}

/** The first eight characters name one request, as a short commit does. */
export function shortRequest(requestId: string): string {
  return requestId.slice(0, 8);
}

/**
 * True when this pending item waits on the supervisor, the time is up, and
 * covey has not reminded the supervisor yet. Covey reminds it once.
 */
export function routeNeedsReminder(route: AskRoute | undefined, nowMs: number): boolean {
  return !!route && route.state === "supervisor" && !route.remindedAt && nowMs - Date.parse(route.at) >= ROUTE_REMIND_MS;
}

/** The most characters of a tool's input that the supervisor's turn shows. */
export const ASK_INPUT_CHARS = 8000;

/**
 * The input of the tool, as the supervisor reads it. The supervisor allows or
 * denies on these words, so an input that is too long is never cut in silence:
 * a command can hide its harmful part after a long harmless start.
 */
function describeInput(input: unknown): string[] {
  const text = JSON.stringify(input) ?? "";
  if (text.length <= ASK_INPUT_CHARS) return [`Input: ${text}`];
  return [
    `Input: ${text.slice(0, ASK_INPUT_CHARS)}…`,
    `The input has ${text.length} characters, and this turn shows the first ${ASK_INPUT_CHARS}. Do not allow what you did not read: deny it, or let the reader decide.`,
  ];
}

/** The turn the supervisor reads. It says what was asked and how to answer. */
export function askTurnText(member: Thread, item: AskItem): string {
  const id = shortRequest(item.requestId);
  const who = `thread ${member.id.slice(0, 8)} "${member.title}"`;
  const lines: string[] = [];
  if (item.kind === "question") {
    lines.push(`covey ask: ${who}, which you spawned, asks a question and waits for the answer.`, "");
    item.questions.forEach((q, i) => {
      lines.push(`${i + 1}. ${q.question}`);
      for (const o of q.options ?? []) lines.push(`   - ${o.label}${o.description ? `: ${o.description}` : ""}`);
    });
    lines.push("", "Answer it with one --choice or --text for each question, in order:",
      `  covey answer ${member.id.slice(0, 8)} ${id} --choice "<label>" | --text "<words>" ...`);
  } else {
    lines.push(`covey ask: ${who}, which you spawned, asks permission and waits.`, "",
      `Tool: ${item.toolName}`, `What: ${item.summary}`, ...describeInput(item.input), "",
      "Decide with:", `  covey answer ${member.id.slice(0, 8)} ${id} --allow | --deny [--message "<why>"]`);
  }
  lines.push("", ASK_THE_READER,
    `Covey does not ask the reader for you. If you do not answer in ${ROUTE_REMIND_MS / 60_000} minutes, covey reminds you once. Only when this thread is archived, moved or deleted does the request go to the reader on the thread that asked.`);
  return lines.join("\n");
}

/** What a supervisor does when the choice is the reader's. Said in the first turn and in the reminder. */
const ASK_THE_READER = "Answer it yourself when you can. If the decision is the reader's to make, ask the reader yourself, in this thread and in your own words, with the context they need. Then run covey answer with what they said. Do not forward the question as it is.";

/**
 * The one reminder (#310). It names the request again and the command, so a
 * supervisor whose session was released and resumed can still answer it.
 */
export function reminderTurnText(member: Thread, item: AskItem): string {
  const how = item.kind === "question"
    ? `covey answer ${member.id.slice(0, 8)} ${shortRequest(item.requestId)} --choice "<label>" | --text "<words>" ...`
    : `covey answer ${member.id.slice(0, 8)} ${shortRequest(item.requestId)} --allow | --deny [--message "<why>"]`;
  return [
    `covey ask: thread ${member.id.slice(0, 8)} "${member.title}", which you spawned, still waits for your answer to the request ${shortRequest(item.requestId)}. Run covey answer with no argument to read it again.`,
    "",
    ASK_THE_READER,
    "If you already asked the reader, wait for what they say, and answer then. Covey sends no more reminders.",
    "",
    `  ${how}`,
  ].join("\n");
}

/** The turn that tells the supervisor the reader holds the request now. */
export function escalatedTurnText(member: Thread, item: AskItem, reason: string): string {
  return `covey ask: the request ${shortRequest(item.requestId)} of thread ${member.id.slice(0, 8)} "${member.title}" now waits on the reader (${reason}). Do not answer it.`;
}

/** The note the member's transcript keeps when the request moves to the reader. */
export function escalatedNote(reason: string): string {
  return `This request first went to the thread that spawned this one. It now waits on you: ${reason}.`;
}
