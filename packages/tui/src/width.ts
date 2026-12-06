import stringWidth from "string-width";

/**
 * The columns a terminal paints for a string, measured by grapheme cluster
 * (#24).
 *
 * A cluster is what the reader sees as one character: `e` and a combining
 * accent, a family emoji of seven code points, a flag of two. A count of code
 * points gave the family 11 columns where the terminal paints 2, so a row that
 * counted inside its pane painted past it and wrapped under the sidebar.
 *
 * Ink lays a row out with `string-width`, so `string-width` decides the width
 * of each cluster here as well. Two measures of one row are two answers, and
 * the row overflows wherever they disagree. Covey only adds speed: printable
 * ASCII is its length, a string with nothing that joins code points is
 * measured one code point at a time, and the width of each cluster is kept in
 * a cache. `Intl.Segmenter` runs only on a string that needs it.
 *
 * The one place covey differs from `string-width` is the tab. `string-width`
 * gives a tab 0 columns, and a terminal moves to the next tab stop, so neither
 * number is right. Covey expands every tab to spaces before a row is painted
 * (`expandTabs`), and `width()` counts a tab that is still there as
 * `TAB_STOP` columns, the most it can become.
 */

/** Tab stops are every four columns, from the start of the line of content.
 *  Eight is what a terminal uses, and in a pane beside the sidebar it pushes a
 *  tab-indented row of Go or of a Makefile off its first row. Four keeps the
 *  shape of the indent and costs half the room. */
export const TAB_STOP = 4;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * A code point that can join the code point beside it into one cluster: a
 * mark, a format character (the ZWJ, the tag characters), a variation
 * selector, a skin tone, a regional indicator, Hangul jamo, the halfwidth
 * sound marks, Thai and Lao SARA AM, and the CR of a CRLF. A string without
 * one is one cluster per code point, and needs no segmenter.
 *
 * A Prepend character outside this list is measured on its own. That counts
 * one column too many for its cluster, never one too few, so a row is never
 * wider than its budget.
 */
const JOINS = /[\p{M}\p{Cf}\u{1100}-\u{11ff}\u{a960}-\u{a97f}\u{d7b0}-\u{d7ff}\u{fe00}-\u{fe0f}\u{ff9e}\u{ff9f}\u{0e33}\u{0eb3}\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}\r]/u;

/** The width of each cluster seen so far. Bounded, so a long session that
 *  meets many different clusters does not grow the client without limit. */
const cache = new Map<string, number>();
const CACHE_MAX = 8192;

/** The columns one grapheme cluster paints. */
export function clusterWidth(g: string): number {
  if (g.length === 1) {
    const c = g.charCodeAt(0);
    if (c >= 0x20 && c < 0x7f) return 1;
    if (c === 0x09) return TAB_STOP;
  }
  let w = cache.get(g);
  if (w === undefined) {
    w = stringWidth(g);
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(g, w);
  }
  return w;
}

/** Whether `s` must go through the segmenter to be cut into clusters. */
function needsSegmenter(s: string): boolean {
  return !PRINTABLE_ASCII.test(s) && JOINS.test(s);
}

/**
 * A run of text that is not printable ASCII, with the one ASCII character
 * before it. A cluster never reaches across a printable ASCII character into
 * the text before it, except that a mark or a keycap joins the character it
 * follows: `e` and an accent, `1` and U+20E3. So the text between two runs is
 * one column per character, and only a run goes through the segmenter.
 */
const RUN = /[\x20-\x7e]?[^\x20-\x7e]+/g;

/** The width of each run seen so far. A word of a language that is not
 *  English, or a row of emoji, repeats down a transcript, and the segmenter
 *  is the slowest part of a measure. Bounded like `cache`. */
const runs = new Map<string, number>();

/** A run longer than this is not kept. A line of CJK text is one run, and
 *  8192 of those would hold megabytes for a key that seldom repeats. */
const RUN_CACHE_MAX_LENGTH = 64;

function runWidth(r: string): number {
  let w = runs.get(r);
  if (w !== undefined) return w;
  w = 0;
  if (!JOINS.test(r)) for (const ch of r) w += clusterWidth(ch);
  else for (const { segment } of segmenter.segment(r)) w += clusterWidth(segment);
  if (r.length > RUN_CACHE_MAX_LENGTH) return w;
  if (runs.size >= CACHE_MAX) runs.clear();
  runs.set(r, w);
  return w;
}

/** The display width of `s`, in terminal columns. */
export function width(s: string): number {
  if (PRINTABLE_ASCII.test(s)) return s.length;
  let w = 0;
  let last = 0;
  for (const m of s.matchAll(RUN)) {
    w += m.index - last + runWidth(m[0]);
    last = m.index + m[0].length;
  }
  return w + s.length - last;
}

/**
 * The grapheme clusters of `s`, in order. A cut made between two of them never
 * splits what the reader sees as one character: never an accent from its
 * letter, and never half of a surrogate pair.
 */
export function graphemes(s: string): string[] {
  if (!needsSegmenter(s)) return Array.from(s);
  const out: string[] = [];
  for (const { segment } of segmenter.segment(s)) out.push(segment);
  return out;
}

/**
 * The longest head of `s` that fits in `n` columns, cut between clusters. It
 * adds no ellipsis; `truncate` in `lines.ts` does that.
 */
export function cutTo(s: string, n: number): string {
  if (n <= 0) return "";
  if (PRINTABLE_ASCII.test(s)) return s.length <= n ? s : s.slice(0, n);
  let used = 0;
  let end = 0;
  for (const g of graphemes(s)) {
    const gw = clusterWidth(g);
    if (used + gw > n) break;
    used += gw;
    end += g.length;
  }
  return s.slice(0, end);
}

/** `s` with spaces after it to fill `n` columns. It never cuts; a string
 *  wider than `n` comes back as it is. This is `padEnd` by columns, which a
 *  title with a wide or a combining character needs. */
export function padTo(s: string, n: number): string {
  const w = width(s);
  return w >= n ? s : s + " ".repeat(n - w);
}

/** `padTo` on the other side, for a right-aligned cell. */
export function padStartTo(s: string, n: number): string {
  const w = width(s);
  return w >= n ? s : " ".repeat(n - w) + s;
}

/**
 * `s` with each tab replaced by the spaces up to the next tab stop.
 *
 * `col` is the column `s` starts at, in the line of content it belongs to, so
 * a line cut into several spans can be expanded one span at a time. A newline
 * starts the count again.
 */
export function expandTabs(s: string, col = 0): string {
  if (!s.includes("\t")) return s;
  let out = "";
  let at = col;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x09) {
      const piece = s.slice(from, i);
      out += piece;
      at += width(piece);
      const n = TAB_STOP - (at % TAB_STOP);
      out += " ".repeat(n);
      at += n;
      from = i + 1;
    } else if (c === 0x0a) {
      out += s.slice(from, i + 1);
      at = 0;
      from = i + 1;
    }
  }
  return out + s.slice(from);
}
