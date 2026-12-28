/**
 * How often a supervisor hears of a thread it spawned, read and said back.
 * The CLI reads it in two commands and the daemon says it in a refusal.
 */
import { CHECK_IN_MAX_MS, CHECK_IN_MIN_MS, type CheckInEvery } from "@covey/protocol";
import { readSpan, timerLabel } from "./timer.js";

/** True for a value the daemon takes. It refuses any other by name and never clamps it. */
export function isCheckInEvery(v: unknown): v is CheckInEvery {
  return v === null || v === "done" || (typeof v === "number" && v >= CHECK_IN_MIN_MS && v <= CHECK_IN_MAX_MS);
}

/** Why a value is refused, for both ends. */
export function checkInEveryError(shown: string): string {
  return `${shown} is not a check-in covey can use. Write a time from ${timerLabel(CHECK_IN_MIN_MS)} to ${timerLabel(CHECK_IN_MAX_MS)} (10m, 4h, 1h30m), \`done\` to hear only of the end, or \`off\``;
}

/** Read `4h`, `done` or `off`. */
export function parseCheckInEvery(word: string): { every: CheckInEvery } | { error: string } {
  const every = word === "off" ? null : word === "done" ? "done" : readSpan(word);
  return (word === "off" || every !== null) && isCheckInEvery(every) ? { every } : { error: checkInEveryError(word) };
}

/** What a setting means, in the words every place uses. */
export function checkInEveryLabel(every: CheckInEvery): string {
  if (every === null) return "off. Its questions still reach you";
  if (every === "done") return "only when it finishes or fails";
  return `every ${timerLabel(every)} while it works, and at once when it finishes or fails`;
}
