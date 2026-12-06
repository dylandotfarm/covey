/**
 * Text selection in the composer (#3).
 *
 * The transcript, the diff and the shell select over `Line[]`, and the
 * composer joins them here: each wrapped row of the draft becomes one `Line`,
 * so `applySelection`, `wordRangeAt` and `wrappedRun` work on it unchanged.
 *
 * The copy is the one thing that differs. The other panes paint text that the
 * reader cannot edit, so `selectedText` rebuilds it from the rows. The draft is
 * the reader's own text, so the copy is a slice of the draft itself: the
 * spaces, the tabs and the newlines come back as the reader typed them.
 */
import type { Line } from "./lines.js";
import { colToIndex } from "./lines.js";
import type { VisualLine } from "./editor.js";
import { caretToVisual } from "./editor.js";

/**
 * The first row of the draft that the composer paints.
 *
 * The window follows the caret, so the caret's row is always on the screen.
 * The painter and the mouse hit test both read this one function, because a
 * hit test that counts from another row selects text the reader did not
 * point at.
 */
export function editorWindow(rows: VisualLine[], cursor: number, maxRows: number): number {
  const { row } = caretToVisual(rows, cursor);
  let first = Math.max(0, rows.length - maxRows);
  if (row < first) first = row;
  else if (row >= first + maxRows) first = row - maxRows + 1;
  return first;
}

/**
 * The wrapped rows of the draft as `Line[]`.
 *
 * A row the wrapper broke carries the `wrap` marker, so a triple click takes
 * the whole line the reader typed and not the row under the pointer. A row
 * that ends at a newline carries no marker.
 */
export function composerLines(rows: VisualLine[]): Line[] {
  return rows.map((r, i) => {
    const line: Line = r.text.length > 0 ? [{ text: r.text }] : [];
    const next = rows[i + 1];
    // A soft break: the next row starts where this one ends. A newline puts
    // one character between them.
    if (next && next.start === r.end) line.wrap = r.start + r.text.length < r.end ? "space" : "char";
    return line;
  });
}

/** The draft offset of a selection end: the row's start plus the characters before the column. */
function offsetAt(rows: VisualLine[], lines: Line[], at: { line: number; col: number }): number {
  const row = rows[Math.max(0, Math.min(at.line, rows.length - 1))];
  if (!row) return 0;
  return row.start + colToIndex(lines[at.line] ?? [], at.col);
}

/**
 * The text a composer selection covers, as a slice of the draft.
 *
 * `from` and `to` are in reading order, as `selectionBounds` gives them.
 */
export function composerSelectedText(
  draft: string,
  rows: VisualLine[],
  from: { line: number; col: number },
  to: { line: number; col: number },
): string {
  const lines = composerLines(rows);
  const a = offsetAt(rows, lines, from);
  const b = offsetAt(rows, lines, to);
  return draft.slice(Math.min(a, b), Math.max(a, b));
}
