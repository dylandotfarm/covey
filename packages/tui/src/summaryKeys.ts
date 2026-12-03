/**
 * The key row at the foot of a project's summary pane (#221).
 *
 * The row is where a reader on a project row looks for the keys, and it is
 * wider than the pane: at 120 columns the pane beside the sidebar is 82
 * columns, at 100 it is 62, and the row naming every key in full is over 100.
 * So the row has four forms, longest first — one for each of those two widths
 * between the whole row and the keys alone — and the pane paints the longest
 * that fits whole (`fitHint`, the title bar's rule from #87). The forms of
 * one row name the same keys, so a narrow pane drops words and never a key.
 * The row does not name every key a project row answers: `r` and `x` on a
 * live project are left out, as they were before #221.
 */

/** What decides which keys a project row answers. */
export type ProjectKeysFor = {
  /** A local project: `g` makes it a repository, and it has no base for `b`. */
  local: boolean;
  /** A row inside ARCHIVED: a leaf with no fold, and `x` and `n` bring it back. */
  archived: boolean;
};

/**
 * The forms of the key row for one project row, longest first.
 *
 * `b` is not offered on a local project and `g` is offered on nothing else: a
 * local project has no remote to take a base from, and a repository project is
 * already a repository. A key that only ever answers with a refusal is worse
 * than a row without it.
 */
export function projectKeyForms({ local, archived }: ProjectKeysFor): string[] {
  if (archived) {
    return [
      "archived · x brings it back · n brings it back and starts a thread · e environment · D remove project",
      "archived · x bring back · n bring back, new thread · e environment · D remove",
      "archived · x restore · n restore + new · e env · D remove",
      "archived · x · n · e · D",
    ];
  }
  const [long, mid, tight, short] = local
    ? ["g make it a git repository", "g git repository", "g git", "g"]
    : ["b base branch", "b base", "b base", "b"];
  return [
    `enter fold · n new thread · ${long} · e environment · ctrl+k add a machine to this project · D remove project`,
    `enter fold · n new thread · ${mid} · e env · ctrl+k add machine · D remove`,
    `enter fold · n new · ${tight} · e env · ctrl+k add · D remove`,
    `enter · n · ${short} · e · ctrl+k · D`,
  ];
}
