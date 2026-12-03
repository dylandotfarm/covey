import type { ClaudeInstall } from "@covey/protocol";

/**
 * Which `claude` a machine runs, said in a way a reader can act on.
 *
 * Covey runs the Claude Code the user installed. So the picker is two things:
 * which `claude` covey runs, when a machine has more than one, and a row that
 * runs `claude update` with the one in force.
 *
 * Pure, and every client reads it, so the same setting has the same words in
 * a terminal and on a phone.
 */

/**
 * One row of the picker. `id` is `""` for "the first `claude` covey finds",
 * `CLAUDE_UPDATE` for the update row, and otherwise the path that goes to
 * `machine.setClaude`.
 *
 * `pickable` is false for a row that cannot be chosen: the update row on a
 * machine with no `claude`. It is shown rather than hidden, so a reader is
 * told why it does nothing.
 */
export interface ClaudeChoice {
  id: string;
  label: string;
  hint: string;
  current: boolean;
  pickable: boolean;
}

/** The id of the row that runs `claude update`. A path always starts with `/`. */
export const CLAUDE_UPDATE = "update";

/** The path `machine.setClaude` wants for a row: `null` for the first one found. */
export function claudeValue(id: string): string | null {
  return id === "" ? null : id;
}

/**
 * What the control panel's own row says now: the version and where it is,
 * or that there is none.
 */
export function claudeValueLabel(install?: ClaudeInstall): string {
  if (!install) return "unknown";
  if (!install.path) return "none on this machine";
  return `${install.version ?? "version unknown"} (${install.path})`;
}

/**
 * The warning the panel row carries, or null: no `claude`, a pick that is
 * gone, or a version outside the range covey was tested with. Each says what
 * to do, because the reader cannot fix what the row does not name (#132).
 */
export function claudeNotice(install?: ClaudeInstall): string | null {
  if (!install) return null;
  return install.reason ?? install.warning ?? null;
}

/**
 * The picker.
 *
 * The default first, then every other `claude` on the machine, then the
 * update. The first one found is not offered twice: as the default it already
 * has its row.
 */
export function claudeChoices(install?: ClaudeInstall): ClaudeChoice[] {
  if (!install) return [];
  const rows: ClaudeChoice[] = [];
  // `found` is absent until a client asks; the `claude` in force is then the
  // first one found only when nobody picked it.
  const found = install.found ?? [];
  const first = found[0] ?? (!install.chosen && install.path ? { path: install.path, version: install.version } : undefined);
  const withVersion = (b: { path: string; version: string | null }) => `${b.path}${b.version ? ` (${b.version})` : ""}`;
  const unread = install.found === undefined;

  rows.push({
    id: "",
    label: first ? `First found: ${withVersion(first)}` : unread ? "The first `claude` covey finds" : "First found: none",
    hint: first || unread ? "the PATH, then the installer's places" : "no `claude` on this machine",
    // A pick that is also the first one found runs the same file, so this
    // row stands for it rather than a second row with the same path.
    current: !!install.path && (!install.chosen || install.path === first?.path),
    pickable: !!first || unread,
  });
  for (const b of found) {
    if (b.path === first?.path) continue;
    rows.push({
      id: b.path,
      label: withVersion(b),
      hint: b.version ? "" : "it would not say its version",
      current: install.chosen && install.path === b.path,
      pickable: true,
    });
  }
  // A pick the list does not hold — a list not read yet — keeps a row, or
  // nothing would be marked as current.
  if (install.chosen && install.path && install.path !== first?.path && !rows.some((r) => r.id === install.path)) {
    rows.push({ id: install.path, label: withVersion({ path: install.path, version: install.version }), hint: "", current: true, pickable: true });
  }
  rows.push({
    id: CLAUDE_UPDATE,
    label: "Update Claude Code",
    hint: install.path ? "runs `claude update`" : "no `claude` to update",
    current: false,
    pickable: !!install.path,
  });
  return rows;
}
