/**
 * The words of the setup checklist (#252), as one answer every client and the
 * daemon read: the terminal's pick, `covey setup`, and the note the first-run
 * chat starts with all say a row the same way.
 *
 * Pure. The rows come from `machine.setup`, which the daemon reads on its own
 * machine.
 */
import type { SetupCause, SetupRow } from "@covey/protocol";

/** The word for each cause, so a row says which problem it is (#132). */
export const SETUP_CAUSE: Record<SetupCause, string> = {
  "not-installed": "not installed",
  "logged-out": "not logged in",
  expired: "login expired",
  "not-running": "not running",
  unreadable: "could not read",
};

/** The mark a row starts with: done, to do, or to do only if the reader wants it. */
export function setupMark(r: SetupRow): string {
  if (r.ok) return "✓";
  return r.need === "optional" ? "·" : "✗";
}

/** What to do about a row, or an empty string for a row that is done. */
export function setupAction(r: SetupRow): string {
  if (r.ok) return "";
  if (r.command) return `!${r.command}`;
  return r.hint ?? "";
}

/** One row as one line, for example `✗ GitHub CLI: not logged in — !gh auth login`. */
export function setupLine(r: SetupRow): string {
  const action = setupAction(r);
  const need = !r.ok && r.need !== "required" ? ` (${r.need})` : "";
  return `${setupMark(r)} ${r.label}${need}: ${r.detail}${action ? ` — ${action}` : ""}`;
}

/** True when Claude Code is there and logged in, so a thread can answer. */
export function claudeReady(rows: SetupRow[]): boolean {
  return rows.some((r) => r.id === "claude" && r.ok);
}

/** The rows still to do, required first. */
export function setupTodo(rows: SetupRow[]): SetupRow[] {
  const rank = { required: 0, recommended: 1, optional: 2 } as const;
  return rows.filter((r) => !r.ok).sort((a, b) => rank[a.need] - rank[b.need]);
}

/**
 * The note the first-run chat starts with: the checklist, and what to do
 * first. With Claude Code not ready, nothing in a thread can answer yet, so
 * the note says the one command that comes first.
 */
export function setupNote(rows: SetupRow[], machine: string): string {
  const lines = [`Setup checklist for ${machine}:`, ...rows.map((r) => `  ${setupLine(r)}`)];
  const claude = rows.find((r) => r.id === "claude");
  if (claude && !claude.ok) {
    const first = setupAction(claude);
    lines.push("", `Claude Code comes first, because the chat runs on it. Type ${first} here. When it is done, covey hands the result to the chat, and the chat takes it from there.`);
  } else if (setupTodo(rows).length) {
    lines.push("", "Type a ! command above to run it here. The tool's own login asks for the credential; covey never sees it.");
  }
  return lines.join("\n");
}

/** The first turn of the first-run chat. Covey writes it, so it goes as a system message. */
export const SETUP_TURN =
  "covey setup: this is the reader's first run of covey on this machine. Run `covey setup` to read the machine's setup checklist. Tell the reader in a few lines what is ready and what is not, then ask what they want to set up: a project from a repository, a local project, a login, or a second machine. Then do it.";
