import { clusterWidth, cutTo, graphemes, width } from "./width.js";

/**
 * Pure text-editing model for the composer.
 *
 * Kept out of React (and out of `App.tsx`) so the cursor arithmetic is unit
 * testable. Two concerns live here:
 *
 *  - **visual wrapping**: the composer word-wraps like the transcript does, so
 *    a long word moves to the next row instead of being chopped mid-token. The
 *    wrap has to report source offsets, because the caret is stored as an index
 *    into the raw value and has to be painted at the right row/column.
 *  - **edit operations**: line- and word-scoped deletes, matching the readline
 *    and macOS conventions (cmd = line, alt = word).
 */

export interface EditState {
  value: string;
  caret: number;
}

/** One rendered row. `text` is what is painted; `[start,end)` are offsets into
 *  the raw value that this row owns, including any trailing run of spaces that
 *  was swallowed by the wrap (so the caret always belongs to exactly one row). */
export interface VisualLine {
  text: string;
  start: number;
  end: number;
}

const isSpace = (c: string | undefined) => c === " " || c === "\t";

// ---------------------------------------------------------------------------
// Paste
// ---------------------------------------------------------------------------

/** How many spaces a pasted tab becomes.
 *
 *  Two, not the eight a terminal uses. The composer is a narrow pane beside
 *  the sidebar, and eight columns for each tab wraps an indented paste on its
 *  first row. Two is also the indent of this repo, so pasted code keeps the
 *  shape it had. */
const TAB_WIDTH = 2;

/** Make a pasted chunk safe to put in the draft.
 *
 *  Line endings become LF, and tabs become spaces. The tab matters because
 *  `width()` counts it as one column but a terminal paints it out to the next
 *  tab stop, which is up to eight. The wrap in `wrapEditorLines` then makes a
 *  row that is too wide, the row overflows the main pane, and the overflow
 *  paints over the sidebar.
 *
 *  `width()` cannot correct this itself. The width of a tab depends on the
 *  column it starts at, and `width()` gets a string with no column. So the tab
 *  is removed at the door instead. After this, one character of a pasted line
 *  is one column, and the caret arithmetic below stays correct. */
export function normalisePaste(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(/\t/g, " ".repeat(TAB_WIDTH));
}

/**
 * Whether a chunk that arrived outside the composer is a paste and not keys.
 *
 * Ink hands a batch of fast keys and a paste to `useInput` as one string, and
 * covey replays a batch key by key wherever a bare letter is a command. A
 * dropped file arrives as a paste of its path, so in the sidebar the path
 * `/tmp/next.png` was an `n` that made a thread and an `x` that archived one.
 *
 * Covey asks for no bracketed paste, so the chunk carries no mark, and the
 * test is the shape of the chunk. A held key repeats one character, and a
 * reader who types two keys inside one paint makes a chunk of two. Three
 * different characters inside one read is a paste: a person cannot type that
 * fast, and every path has more than three.
 */
export function isPasteChunk(chunk: string): boolean {
  return new Set(chunk).size >= 3;
}

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

/** Word-wrap `value` to `w` columns, preserving source offsets. */
export function wrapEditorLines(value: string, w: number): VisualLine[] {
  const cols = Math.max(1, Math.floor(w));
  const out: VisualLine[] = [];
  let base = 0;
  for (const logical of value.split("\n")) {
    wrapOne(logical, base, cols, out);
    base += logical.length + 1; // + the newline itself
  }
  return out;
}

/** The offset of each grapheme cluster of `text`, and `text.length` last.
 *  A row may start or end only at one of these, so the wrap never cuts an
 *  accent from its letter or an emoji in half (#24). */
function clusterBounds(text: string): { at: number[]; w: number[] } {
  const at: number[] = [];
  const w: number[] = [];
  let i = 0;
  for (const g of graphemes(text)) { at.push(i); w.push(clusterWidth(g)); i += g.length; }
  at.push(i);
  return { at, w };
}

function wrapOne(text: string, base: number, w: number, out: VisualLine[]): void {
  if (text.length === 0) {
    out.push({ text: "", start: base, end: base });
    return;
  }
  const b = clusterBounds(text);
  const bound = new Set(b.at);
  /** The first cluster boundary at or after `i`. */
  const snap = (i: number) => { while (i < text.length && !bound.has(i)) i++; return i; };
  let start = 0;
  let k = 0; // the index of the cluster that starts at `start`
  while (start < text.length) {
    // Longest run of whole clusters from `start` that fits in w columns. The
    // first cluster always goes, so a cluster wider than the row cannot stall.
    let j = k;
    let acc = 0;
    while (j < b.w.length) {
      const cw = b.w[j]!;
      if (acc + cw > w && j > k) break;
      acc += cw;
      j++;
    }
    const end = b.at[j]!;
    if (end >= text.length) {
      out.push({ text: text.slice(start), start: base + start, end: base + text.length });
      return;
    }
    // Prefer breaking at the last space inside the window; otherwise this is a
    // single token longer than the line, so hard-break it.
    let brk = -1;
    for (let i = end; i > start; i--) {
      if (isSpace(text[i]) && bound.has(i)) { brk = i; break; }
    }
    let next: number;
    let shown: number;
    if (brk > start) {
      let ws = brk;
      while (ws < text.length && isSpace(text[ws])) ws++;
      next = snap(ws);
      shown = brk; // trailing spaces are owned by the row but not painted
    } else {
      next = end;
      shown = end;
    }
    if (next <= start) next = b.at[k + 1]!; // never stall
    out.push({ text: text.slice(start, shown), start: base + start, end: base + next });
    start = next;
    while (b.at[k]! < start) k++;
  }
}

/** The caret after the grapheme cluster at `caret`: one arrow key, one
 *  forward delete. A cluster is one character to the reader, so the caret
 *  never stops inside one, and a delete never leaves half of an emoji. */
export function nextCaret(v: string, caret: number): number {
  if (caret >= v.length) return v.length;
  const end = lineEnd(v, caret);
  if (caret === end) return caret + 1; // the newline
  const g = graphemes(v.slice(caret, end))[0]!;
  return caret + g.length;
}

/** The caret before the grapheme cluster that ends at `caret`. */
export function prevCaret(v: string, caret: number): number {
  if (caret <= 0) return 0;
  const start = lineStart(v, caret);
  if (caret === start) return caret - 1; // the newline
  const gs = graphemes(v.slice(start, caret));
  return caret - gs[gs.length - 1]!.length;
}

/** The grapheme cluster that starts at `i`, or `""` at the end of `text`.
 *  The composer paints the caret over it. */
export function clusterAt(text: string, i: number): string {
  return i >= text.length ? "" : graphemes(text.slice(i))[0]!;
}

/** Row/column of the caret within `lines`. */
export function caretToVisual(lines: VisualLine[], caret: number): { row: number; col: number } {
  if (lines.length === 0) return { row: 0, col: 0 };
  let row = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.start <= caret) row = i;
    else break;
  }
  const line = lines[row]!;
  return { row, col: Math.max(0, Math.min(caret - line.start, line.text.length)) };
}

/** Inverse of `caretToVisual`, clamped into range. `col` is an offset into
 *  the row's text, and it moves back to the start of the cluster it falls in. */
export function visualToCaret(lines: VisualLine[], row: number, col: number): number {
  if (lines.length === 0) return 0;
  const line = lines[Math.max(0, Math.min(row, lines.length - 1))]!;
  const at = Math.max(0, Math.min(col, line.text.length));
  return line.start + cutTo(line.text, width(line.text.slice(0, at))).length;
}

// ---------------------------------------------------------------------------
// Boundaries
// ---------------------------------------------------------------------------

/** Start of the logical (newline-delimited) line containing `caret`. */
export function lineStart(v: string, caret: number): number {
  if (caret <= 0) return 0;
  return v.lastIndexOf("\n", caret - 1) + 1;
}

/** End of the logical line containing `caret`, excluding the newline. */
export function lineEnd(v: string, caret: number): number {
  const i = v.indexOf("\n", caret);
  return i < 0 ? v.length : i;
}

/** Start of the word before `caret`, skipping any whitespace first. */
export function wordStart(v: string, caret: number): number {
  let i = Math.max(0, Math.min(caret, v.length));
  while (i > 0 && /\s/.test(v[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(v[i - 1]!)) i--;
  return i;
}

/** End of the word after `caret`, skipping any whitespace first. */
export function wordEnd(v: string, caret: number): number {
  let i = Math.max(0, Math.min(caret, v.length));
  while (i < v.length && /\s/.test(v[i]!)) i++;
  while (i < v.length && !/\s/.test(v[i]!)) i++;
  return i;
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

const cut = (v: string, from: number, to: number): EditState => ({
  value: v.slice(0, from) + v.slice(to),
  caret: from,
});

export function insert(s: EditState, text: string): EditState {
  return { value: s.value.slice(0, s.caret) + text + s.value.slice(s.caret), caret: s.caret + text.length };
}

export function deleteBack(s: EditState): EditState {
  return s.caret === 0 ? s : cut(s.value, prevCaret(s.value, s.caret), s.caret);
}

export function deleteForward(s: EditState): EditState {
  return s.caret >= s.value.length ? s : cut(s.value, s.caret, nextCaret(s.value, s.caret));
}

/** cmd+backspace — delete to the start of the current line. When the caret
 *  is already at the start of the line, delete the newline before it, so the
 *  line joins the line above (#47). At the start of the draft, do nothing. */
export function deleteToLineStart(s: EditState): EditState {
  const from = lineStart(s.value, s.caret);
  return from === s.caret ? deleteBack(s) : cut(s.value, from, s.caret);
}

/** cmd+delete — delete to the end of the current line. When the caret is
 *  already at the end of the line, delete the newline after it, so the next
 *  line joins this one. At the end of the draft, do nothing. */
export function deleteToLineEnd(s: EditState): EditState {
  const to = lineEnd(s.value, s.caret);
  return to === s.caret ? deleteForward(s) : cut(s.value, s.caret, to);
}

/** alt+backspace — delete the word before the caret. */
export function deleteWordBack(s: EditState): EditState {
  return cut(s.value, wordStart(s.value, s.caret), s.caret);
}

/** alt+delete — delete the word after the caret. */
export function deleteWordForward(s: EditState): EditState {
  return cut(s.value, s.caret, wordEnd(s.value, s.caret));
}

/** Move the caret one visual row up/down, keeping the column where possible. */
export function moveVisualRow(s: EditState, lines: VisualLine[], delta: -1 | 1): number {
  const { row, col } = caretToVisual(lines, s.caret);
  const next = row + delta;
  if (next < 0) return 0;
  if (next >= lines.length) return s.value.length;
  // Keep the screen column, not the offset: a row of wide characters holds
  // half as many of them in the same columns.
  const target = lines[next]!;
  const cols = width(lines[row]!.text.slice(0, col));
  return target.start + cutTo(target.text, cols).length;
}
