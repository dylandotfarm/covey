import { questionAnswers, questionAsks, type ApprovalItem, type QuestionItem, type ShellRunItem, type TimelineItem, type ToolCallItem, type UserMessageItem } from "@covey/protocol";
import { actionTarget, isLocalItem, localItemMark, type LocalUserItem, approvalFold, askRouteLabel, supervisorTurn, noteFold, shellEnd, shellFailed, tableAt, type ChainRow, type SaidRow, type Table } from "@covey/client";
import { cutTargets, linkSpans, splitAtTargets, targetUri, threadFileUri, toolLink, wordAt, type LinkContext } from "./links.js";
import { T, themeGeneration } from "./theme.js";
import { clusterWidth, cutTo, expandTabs, graphemes, padTo, width } from "./width.js";

/**
 * Pure rendering of timeline items into styled lines. Doing this outside React
 * gives us exact line counts, so the transcript can be scrolled and
 * virtualised (only visible lines become <Text> nodes).
 */
export interface Span {
  text: string;
  color?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  inverse?: boolean;
  /**
   * What a click on this span opens, as a URI. Held apart from `text` on
   * purpose: an OSC 8 escape inside `text` would be counted as printable
   * columns by `width()` below, and the wrap would be wrong.
   */
  link?: string;
  /**
   * The id of an action a click on this span runs (#277), from a reply's
   * `[label](covey:run/<id>)`. It is never a `link`: a terminal would hand
   * the scheme to the operating system, and an action runs only when covey
   * asks the reader first.
   */
  action?: string;
  /**
   * What a click on this span does to a message that did not send: send it
   * again, or put it back in the composer. The turn id names the message.
   */
  local?: { turnId: string; act: "retry" | "edit" };
  /**
   * Blank columns the renderer added to draw a block, not content: the run
   * that pushes a message to the right edge, and the block's own padding
   * inside it. The screen needs them, the clipboard does not, so
   * `selectedText` starts a copy after them.
   */
  pad?: boolean;
}
/**
 * One painted row.
 *
 * A row is not a line of content. `wrapSpans` cuts a paragraph into as many
 * rows as the pane is narrow, and `wrap` records that it did so — and why —
 * on the row the break ends. `selectedText` reads it to put the paragraph back
 * together, so a copy does not carry the pane width onto the clipboard.
 *
 * - `"space"`: the wrap broke at a word boundary and ate the space there. Put
 *   one back to rejoin.
 * - `"char"`: the wrap broke inside a token too long for one row. Rejoin with
 *   nothing.
 * - absent: the break after this row is a real newline in the content.
 *
 * A renderer that builds a new array from a wrapped one — the padding of a
 * user message, the two-space indent of an assistant one — has to carry the
 * marker across with `withWrap`, or the row it makes claims a break the
 * content never had.
 */
export interface Line extends Array<Span> {
  wrap?: "space" | "char";
  /**
   * The file this row names, when the row is one `covey show` drew (#163). A
   * click on it opens the preview overlay, so `layoutTranscript` collects these
   * into a map from line to file the way it already collects `toggles`.
   *
   * Every row of a wrapped name carries it: a reader who clicks the second row
   * of a long file name asked for the same picture as one who clicked the first.
   */
  media?: { path: string; name: string };
}

/** Carry `src`'s wrap marker onto a row rebuilt from it. */
export function withWrap(line: Line, src: Line): Line {
  if (src.wrap) line.wrap = src.wrap;
  return line;
}

export { width, clusterWidth, graphemes, cutTo, padTo, padStartTo, expandTabs, TAB_STOP } from "./width.js";

/**
 * Each span of one line of content with its tabs expanded, counted from the
 * start of the line. A tab must not reach the terminal: its width depends on
 * the column it starts at, which `width()` cannot know, and a terminal paints
 * it out to a stop of eight (#24). Spans with no tab come back as they are.
 */
function expandSpanTabs(spans: Span[]): Span[] {
  if (!spans.some((sp) => sp.text.includes("\t"))) return spans;
  let col = 0;
  return spans.map((sp) => {
    const text = expandTabs(sp.text, col);
    const nl = text.lastIndexOf("\n");
    col = nl < 0 ? col + width(text) : width(text.slice(nl + 1));
    return text === sp.text ? sp : { ...sp, text };
  });
}

/**
 * Word-wrap a single paragraph of spans to `w` columns.
 *
 * `links` turns on link detection, which runs *before* the wrap: a path that
 * crosses a row boundary is scanned whole here, and each piece the wrap cuts
 * keeps the `link` field, so both rows open the same file.
 *
 * `hang` indents every row after the first by that many columns, and takes
 * them out of the width those rows get. It is for a row that carries a mark
 * in front of its text — a fold's arrow, a tool's tick, a note's dash. Those
 * rows used to wrap flush against the pane's left edge, where the transcript's
 * own prose starts two columns in, so a long one read as a new row rather than
 * as the rest of the one above it. Four columns is where an open note already
 * puts its body.
 */
export function wrapSpans(spans: Span[], w: number, links?: LinkContext, hang = 0): Line[] {
  spans = expandSpanTabs(spans);
  if (links) spans = linkSpans(spans, links);
  const lines: Line[] = [];
  let cur: Line = [];
  let curW = 0;
  /** `sw` is the span's width when the caller measured it already: the wrap
   *  measures every token, and a second measure of it was a third of the cost. */
  const push = (sp: Span, sw = width(sp.text)) => { cur.push(sp); curW += sw; };
  /** The room this row has: the first keeps `w`, the rest pay for the indent. */
  const room = () => (hang && lines.length > 0 ? Math.max(1, w - hang) : w);
  /** `how` says why this row ends, so a copy can put back what the wrap took
   *  out: a space at a word break, nothing inside a token. */
  const flush = (how: Line["wrap"]) => {
    while (cur.length && /^\s+$/.test(cur[cur.length - 1]!.text)) cur.pop();
    cur.wrap = how;
    lines.push(cur); cur = []; curW = 0;
  };
  /** Cut a token that is wider than the room, filling this row and the next. */
  /** It cuts between grapheme clusters, so an accent never leaves its
   *  letter and an emoji is never cut in half (#24). A cluster wider than a
   *  whole row still goes on a row of its own rather than stall the loop. */
  const hardBreak = (sp: Span, tok: string) => {
    let take = "";
    let takeW = 0;
    for (const g of graphemes(tok)) {
      const gw = clusterWidth(g);
      if (takeW + gw > room() - curW && (take || curW > 0)) {
        if (take) push({ ...sp, text: take }, takeW);
        flush("char");
        take = ""; takeW = 0;
      }
      take += g; takeW += gw;
    }
    if (take) push({ ...sp, text: take }, takeW);
  };
  for (const sp of spans) {
    const tokens = sp.text.split(/(\s+)/).filter((t) => t.length > 0);
    for (const tok of tokens) {
      const tw = width(tok);
      if (curW + tw <= room()) { push({ ...sp, text: tok }, tw); continue; }
      if (/^\s+$/.test(tok)) { flush("space"); continue; }
      if (tw > room()) { hardBreak(sp, tok); continue; }
      // It does not fit here, so it lands on the next row — and under `hang`
      // that row is `hang` columns narrower than this one. Ask again from
      // there: a token between `w - hang` and `w` fits the row it was
      // measured against and overflows the row it lands on, which is a line
      // the terminal wraps and the layout counts as one (`resize.test.ts`).
      flush("space");
      if (tw > room()) { hardBreak(sp, tok); continue; }
      push({ ...sp, text: tok }, tw);
    }
  }
  if (cur.length || lines.length === 0) lines.push(cur);
  // trim leading whitespace spans on wrapped lines, then hang the rest of the
  // rows under the first one's text.
  const pad = " ".repeat(hang);
  const out = lines.map((l, i) => (i === 0 ? l : hang ? withWrap([{ text: pad }, ...trimLeading(l)], l) : trimLeading(l)));
  // The last row has nothing left to join to. Text that ends on a column
  // boundary flushes and leaves `cur` empty, and a marker left there would
  // claim the *next* paragraph as a continuation of this one.
  delete out[out.length - 1]!.wrap;
  return out;
}

function trimLeading(l: Line): Line {
  const out: Line = [...l];
  withWrap(out, l);
  while (out.length && /^\s+$/.test(out[0]!.text)) out.shift();
  return out;
}

/** Minimal markdown: fences, headers, bullets, tables, inline code, bold, links. */
export function markdownToLines(text: string, w: number, base: Partial<Span> = {}, links?: LinkContext): Line[] {
  const out: Line[] = [];
  const src = text.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  let fenceLang = "";
  for (let i = 0; i < src.length; i++) {
    // A tab is expanded from the start of its own line of content, before
    // a fence is padded or a list indent is read (#24).
    const raw = expandTabs(src[i]!);
    const fence = raw.match(/^\s*```(\w*)/);
    if (fence) {
      if (!inFence) { inFence = true; fenceLang = fence[1] ?? ""; out.push([{ text: fenceLang ? ` ${fenceLang} ` : " ", color: T.subtle, bg: T.surfaceAlt }]); }
      else { inFence = false; }
      continue;
    }
    if (inFence) {
      const padded = padTo(raw, w);
      for (const l of wrapSpans([{ text: padded, color: T.code, bg: T.surface }], w, links)) out.push(l);
      continue;
    }
    if (raw.trim() === "") { out.push([]); continue; }
    const table = tableAt(src, i);
    if (table) { out.push(...tableToLines(table, w, base, links)); i = table.end - 1; continue; }
    const h = raw.match(/^(#{1,6})\s+(.*)$/);
    if (h) { out.push(...wrapSpans(inline(h[2]!, { ...base, bold: true, color: T.text }, links), w, links)); continue; }
    const bullet = raw.match(/^(\s*)([-*•]|\d+\.)\s+(.*)$/);
    if (bullet) {
      const indent = bullet[1]!.length;
      const marker = bullet[2] === "-" || bullet[2] === "*" ? "•" : bullet[2]!;
      const lead = " ".repeat(indent) + marker + " ";
      const body = wrapSpans(inline(bullet[3]!, base, links), Math.max(10, w - width(lead)), links);
      // The wrap marker is deliberately dropped here. Every row of a list item
      // carries a lead — the marker, then an indent that lines up under it —
      // so a rejoined item would put that indent in the middle of the
      // sentence. A list reads as one line per row, and copies that way too.
      body.forEach((l, i) => out.push([{ text: i === 0 ? lead : " ".repeat(width(lead)), color: T.subtle }, ...l]));
      continue;
    }
    out.push(...wrapSpans(inline(raw, base, links), w, links));
  }
  return out;
}

/** The room between two columns. */
const TABLE_GAP = 2;

/**
 * Lay a table out in aligned columns: the header in bold, a rule under it,
 * and each cell padded to its column. A table wider than the pane gives up
 * width from its widest columns first, and a cell then wraps inside its own
 * column, so the columns stay aligned however narrow the pane is.
 */
function tableToLines(t: Table, w: number, base: Partial<Span>, links?: LinkContext): Line[] {
  const n = t.header.length;
  const cells = [t.header.map((c) => inline(c, { ...base, bold: true, color: T.text }, links)), ...t.rows.map((r) => r.map((c) => inline(c, base, links)))];
  const spanW = (sp: Span[]) => sp.reduce((a, s) => a + width(s.text), 0);
  const cols = t.header.map((_, j) => Math.max(1, ...cells.map((r) => spanW(r[j]!))));
  const room = w - TABLE_GAP * (n - 1);
  // Every column may keep at least an equal share; only what a column asks
  // for above that share is taken back, widest first, until the table fits.
  const floor = Math.max(1, Math.floor(room / n));
  let total = cols.reduce((a, b) => a + b, 0);
  while (total > room) {
    let j = 0;
    for (let k = 1; k < n; k++) if (cols[k]! > cols[j]!) j = k;
    if (cols[j]! <= floor) break;
    cols[j]!--; total--;
  }
  const out: Line[] = [];
  const pad = (line: Line, j: number): Line => {
    const gap = cols[j]! - line.reduce((a, s) => a + width(s.text), 0);
    if (gap <= 0) return line;
    const a = t.align[j]!;
    const left = a === "right" ? gap : a === "center" ? Math.floor(gap / 2) : 0;
    return [...(left ? [{ text: " ".repeat(left) }] : []), ...line, ...(gap - left ? [{ text: " ".repeat(gap - left) }] : [])];
  };
  cells.forEach((row, ri) => {
    const wrapped = row.map((sp, j) => wrapSpans(sp, cols[j]!, links));
    const height = Math.max(...wrapped.map((l) => l.length));
    for (let k = 0; k < height; k++) {
      const line: Line = [];
      for (let j = 0; j < n; j++) {
        if (j) line.push({ text: " ".repeat(TABLE_GAP) });
        line.push(...pad(wrapped[j]![k] ?? [], j));
      }
      // The trailing pad of the last column is dropped, so a copy of the row
      // does not end in spaces. The wrap marker is not carried: every row of
      // the table is a row of its own, like a list item.
      while (line.length && /^\s+$/.test(line[line.length - 1]!.text)) line.pop();
      out.push(line);
    }
    if (ri === 0) out.push([{ text: cols.map((c) => "─".repeat(c)).join(" ".repeat(TABLE_GAP)), color: T.subtle }]);
  });
  return out;
}

function inline(s: string, base: Partial<Span>, links?: LinkContext): Span[] {
  const spans: Span[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0; let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) spans.push({ ...base, text: s.slice(last, m.index) });
    if (m[1]) spans.push({ ...base, text: m[1].slice(1, -1), color: T.code });
    // A markdown link hides its target, so the label is coloured to say that
    // there is one. `[text](url)` used to render as its own raw source.
    else if (m[4] !== undefined) {
      const action = links?.actions ? actionTarget(m[5]!) : null;
      const uri = links && !action ? targetUri(m[5]!, links) : null;
      if (action && links!.actions!.has(action)) spans.push({ ...base, text: m[4], color: T.accent, bold: true, action });
      else spans.push(uri ? { ...base, text: m[4], color: T.info, link: uri } : { ...base, text: m[4], color: T.info });
    }
    else spans.push({ ...base, text: m[0].slice(2, -2), bold: true, color: T.text });
    last = m.index + m[0].length;
  }
  if (last < s.length) spans.push({ ...base, text: s.slice(last) });
  return spans;
}

/**
 * How far the user has got through a pending `AskUserQuestion`. The questions
 * are stepped through one at a time, so the renderer needs both the row the
 * cursor sits on and the answers already given.
 */
export interface QuestionUi {
  /** Highlighted row of the current question; `options.length` = the free-text row. */
  cursor: number;
  /** One answer for each question already stepped past, in order. */
  answered: string[];
}

export interface RenderOpts {
  width: number;
  expanded: Set<string>;
  question?: QuestionUi;
  /** Turns paths and URLs into links. Omit it to draw plain text. */
  links?: LinkContext;
}

/** The blank columns inside a message block, on each side of the words. */
const BLOCK_PAD = 2;

/**
 * The heading of a turn covey sent itself, for a message written before
 * `UserMessageItem.system` existed or by a daemon older than it.
 *
 * `integrate/news.ts` writes this line and nothing else does. Keep the two
 * together: the fallback is what makes a thread already on disk read right.
 */
const SYSTEM_PREFIX = "covey watch:";

/**
 * Did covey write this message, rather than the reader?
 *
 * The daemon marks what it sends (`system`). The prefix is the fallback, for
 * the pull-request news already in a transcript and for a client newer than
 * the daemon it is talking to.
 */
export function isSystemMessage(item: TimelineItem): boolean {
  if (item.kind !== "user") return false;
  return item.system === true || item.text.startsWith(SYSTEM_PREFIX);
}

/** `n` blank columns the clipboard never sees, or nothing at all when n is 0. */
function indent(n: number): Span[] {
  return n > 0 ? [{ text: " ".repeat(n), pad: true }] : [];
}

/**
 * Only the agent's own reply paints a live action link (#277). A note, a tool
 * result and the reader's message hold text that a page or a person wrote, and
 * a `covey:run/…` there is text.
 */
function agentOnlyActions(item: TimelineItem, o: RenderOpts): RenderOpts {
  return o.links?.actions && item.kind !== "assistant" ? { ...o, links: { ...o.links, actions: undefined } } : o;
}

/**
 * The last line under the reader's message: where it went, or, for a local
 * message, where it is. A local message is neither folded nor queued, because
 * the daemon has not got it.
 */
function userTail(item: UserMessageItem): Span[] | null {
  if (isLocalItem(item)) return localFoot(item);
  // Deliberately not "will be read next": the CLI folds this in at a tool
  // boundary and does not say when, so claiming a moment would be a guess.
  if (item.folded) return [{ text: "↳ sent into the turn already running", color: T.info, italic: true }];
  if (item.queued) return [{ text: "queued · will send when the current turn finishes", color: T.subtle, italic: true }];
  return null;
}

/**
 * The mark under a message the daemon has not put in the transcript yet:
 * quiet while it goes, and red with two clicks when it did not go.
 */
function localFoot(item: LocalUserItem): Span[] | null {
  const mark = localItemMark(item, "Click");
  if (mark === null) return null;
  if (item.local !== "failed" && item.local !== "waiting") return [{ text: mark, color: T.subtle, italic: true }];
  const turnId = item.turnId!;
  return [
    item.local === "failed" ? { text: mark, color: T.danger, local: { turnId, act: "retry" } } : { text: mark, color: T.subtle, italic: true },
    { text: " · ", color: T.subtle },
    { text: "edit", color: T.subtle, local: { turnId, act: "edit" } },
  ];
}

/** Render one item to lines, including its trailing blank line. */
export function renderItem(item: TimelineItem, o: RenderOpts): Line[] {
  const w = Math.max(20, o.width); o = agentOnlyActions(item, o); const own = coveyOwn(item, w, o); if (own) return own;
  switch (item.kind) {
    case "user": {
      const system = isSystemMessage(item);
      const bg = system ? T.systemBg : T.userBg;
      const max = Math.min(w - 4, Math.max(20, Math.floor(w * 0.8)));
      const body = markdownToLines(item.text, max, { color: T.text }, o.links);
      // The block hugs its longest row rather than filling the pane. "yes" is
      // then a small block and not an eighty-column bar, which is what makes
      // the right edge below read as a message rather than as a margin.
      const inner = Math.max(1, ...body.map(lineWidth));
      // The reader's own words sit against the right edge and covey's against
      // the left, so which side a block is on says who wrote it before a
      // colour does.
      const lead = system ? 0 : Math.max(0, w - inner - BLOCK_PAD * 2);
      // A rail down covey's block, in place of one of its two blank columns.
      // Two near-black grounds are one colour on a terminal that has 256 of
      // them — Gruvbox rounds both to the same index — and this is a glyph, so
      // it says whose block it is wherever the colours land.
      const rail: Span[] = system ? [{ text: "▌", color: T.system }] : [];
      // `pad`, and painted: the block needs the columns, the clipboard does not.
      const blank = { text: " ".repeat(BLOCK_PAD - rail.length), bg, pad: true };
      const block = (l: Line): Line => withWrap([
        ...indent(lead),
        ...rail,
        blank,
        ...l.map((sp) => ({ ...sp, bg })),
        { text: " ".repeat(Math.max(0, inner - lineWidth(l)) + BLOCK_PAD), bg },
        // `withWrap`, because this row replaces the wrapped one: without it the
        // block padding would hide every soft break in the message.
      ], l);
      const lines: Line[] = body.map(block);
      // A block covey wrote says so on its own first row. The text under it is
      // addressed to the agent — "fix it, commit, and push" — and a reader who
      // takes that for an instruction of their own has been misled by the one
      // thing the transcript is for.
      if (system) lines.unshift(block([{ text: "covey", color: T.system, bold: true }]));
      // A footer keeps the block's right edge, so the meta of a message lines
      // up under the message rather than under the pane.
      const foot = (spans: Span[]) => lines.push([...indent(Math.max(0, lead + inner + BLOCK_PAD * 2 - spans.reduce((a, sp) => a + width(sp.text), 0))), ...spans]);
      // An attachment reads as a tag — `[shot.png]` — inside the text itself,
      // so it needs no line of its own. The footer stays for a file the text
      // does not name: a message sent before tags existed, or one folded in by
      // another client. A dropped directory was one tag, `[notes/]`, so the
      // whole group answers to its directory and the footer names it once.
      const shown = new Set<string>();
      const unnamed = item.attachments.filter((a) => {
        const label = a.dir ? `${a.dir}/` : a.name;
        if (item.text.includes(a.dir ?? a.name) || shown.has(label)) return false;
        shown.add(label);
        return true;
      });
      if (unnamed.length) foot([{ text: [...shown].map((l) => `⎘ ${l}`).join("  "), color: T.subtle }]);
      const tail = userTail(item);
      if (tail) foot(tail);
      lines.push([]);
      return lines;
    }
    case "assistant": {
      const lines = markdownToLines(item.text, w - 2, { color: T.text }, o.links).map((l) => withWrap([{ text: "  " }, ...l], l));
      if (item.streaming) { const last = lines[lines.length - 1] ?? []; lines[lines.length - 1] = [...last, { text: "▍", color: T.accent }]; }
      lines.push([]);
      return lines;
    }
    case "thinking": {
      const open = o.expanded.has(item.id);
      const head: Line = [{ text: "  ", }, { text: open ? "▾" : "▸", color: T.subtle }, { text: item.streaming ? " thinking…" : " thought", color: T.subtle, italic: true }];
      if (!open) return [head];
      return [head, ...markdownToLines(item.text, w - 6, { color: T.subtle, italic: true }, o.links).map((l) => withWrap([{ text: "    " }, ...l], l))];
    }
    case "tool": {
      const bg = item.background;
      const icon = bg ? (bg.state === "running" ? "⇥" : bg.state === "failed" ? "✗" : bg.state === "stopped" ? "⊘" : "✓")
        : item.status === "running" ? "◐" : item.status === "error" ? "✗" : item.status === "denied" ? "⊘" : "✓";
      const color = bg ? (bg.state === "running" ? T.info : bg.state === "failed" ? T.danger : bg.state === "stopped" ? T.warning : T.success)
        : item.status === "running" ? T.working : item.status === "error" ? T.danger : item.status === "denied" ? T.warning : T.success;
      const open = o.expanded.has(item.id);
      // The summary is already cut to 80 characters by `summariseTool`, so a
      // link found in *that* text would point at nothing. The target comes
      // from the tool input, which travels whole on the item.
      const link = toolLink(item.input, o.links);
      const head: Line = [{ text: "  " }, { text: icon, color }, { text: " " }, { text: item.summary, color: T.muted, link }];
      // A backgrounded call has no duration worth showing until it settles —
      // the turn stopped waiting, the work did not stop.
      if (bg) head.push({ text: bg.state === "running" ? "  in the background" : bg.state === "completed" ? "  background · done" : `  background · ${bg.state}`, color: bg.state === "running" ? T.info : T.faint });
      else if (item.durationMs != null && item.status !== "running") head.push({ text: `  ${fmtMs(item.durationMs)}`, color: T.faint });
      // The CLI's task summary restates the call's own description, so on a
      // clean finish "background · done" has already said it. It earns the
      // room only when the task did not simply succeed.
      if (bg?.summary && (bg.state === "failed" || bg.state === "stopped")) head.push({ text: `  ${bg.summary}`, color: T.danger });
      const headLines = wrapSpans(head, w, undefined, 4);
      if (!open) return headLines;
      const out = [...headLines];
      if (bg?.summary) out.push(...wrapSpans([{ text: "    background: " + bg.summary, color: T.subtle }], w, o.links));
      if (bg?.outputFile) out.push(...wrapSpans([{ text: "    output file " + bg.outputFile, color: T.faint }], w, o.links));
      const input = JSON.stringify(item.input, null, 2) ?? "";
      out.push([{ text: "    input", color: T.faint }]);
      for (const l of input.split("\n").slice(0, 40)) out.push(...wrapSpans([{ text: "    " + l, color: T.subtle }], w, o.links));
      if (item.output != null) {
        out.push([{ text: "    output", color: T.faint }]);
        const outLines = item.output.split("\n");
        for (const l of outLines.slice(0, 60)) out.push(...wrapSpans([{ text: "    " + l, color: item.isError ? T.danger : T.subtle }], w, o.links));
        if (outLines.length > 60) out.push([{ text: `    … ${outLines.length - 60} more lines`, color: T.faint }]);
      }
      out.push([]);
      return out;
    }
    case "approval": {
      const pending = item.status === "pending";
      const color = pending ? T.warning : item.status === "allowed" ? T.success : T.subtle;
      const label = pending ? "needs approval" : item.status;
      const lines = [...wrapSpans([{ text: "  " }, { text: "⚠", color }, { text: ` ${item.toolName}: `, color: T.text, bold: pending }, { text: item.summary, color: T.muted }, { text: `  ${label}`, color }], w), ...routeLines(item, w)];
      if (pending) {
        const detail = item.toolName === "Bash" ? String((item.input as any)?.command ?? "") : JSON.stringify(item.input);
        for (const l of detail.split("\n").slice(0, 12)) lines.push(...wrapSpans([{ text: "    " + l, color: T.code }], w, o.links));
        lines.push([{ text: "    y", color: T.accent, bold: true }, { text: " allow  ", color: T.muted }, ...(item.suggestions.length ? [{ text: "a", color: T.accent, bold: true }, { text: " always allow  ", color: T.muted }] : []), { text: "n", color: T.accent, bold: true }, { text: " deny", color: T.muted }]);
      }
      return lines;
    }
    case "question": {
      const pending = item.status === "pending";
      const asks = questionAsks(item);
      const cursor = o.question?.cursor ?? 0;
      // While the request is open the answers live in the client, because the
      // daemon only hears them once the whole set is sent.
      const answered = pending ? o.question?.answered ?? [] : questionAnswers(item);
      // The question being answered now. Past the end once the last answer is
      // in and the round trip to the daemon has not landed yet.
      const current = pending ? answered.length : -1;
      const lines: Line[] = [...routeLines(item, w)];
      asks.forEach((ask, qi) => {
        // Questions ahead of the current one stay hidden: the user cannot act
        // on them yet, and the counter already says they are coming. A settled
        // item shows the lot, answered or expired.
        if (pending && qi > current) return;
        const live = qi === current;
        const opts = ask.options ?? [];
        const count = asks.length > 1 ? ` (${qi + 1} of ${asks.length})` : "";
        lines.push(...wrapSpans([
          { text: "  " }, { text: "?", color: T.awaiting, bold: true },
          { text: " " + ask.question, color: T.text },
          ...(count ? [{ text: count, color: T.faint }] : []),
        ], w, o.links));
        // An answered question in a set keeps only its answer; repeating every
        // option it had would bury the one still being asked.
        if (live || asks.length === 1) {
          opts.forEach((op, i) => {
            const sel = live && cursor === i;
            lines.push(...wrapSpans([
              { text: sel ? "  ❯ " : "    ", color: T.accent, bold: true },
              { text: `${i + 1}. `, color: live ? T.accent : T.subtle, bold: live },
              { text: op.label, color: T.text, bg: sel ? T.selection : undefined, bold: sel },
              ...(op.description ? [{ text: ` — ${op.description}`, color: T.subtle, bg: sel ? T.selection : undefined }] : []),
            ], w));
          });
        }
        if (live) {
          // A free-text row so a custom answer is a visible choice rather than a
          // hidden affordance.
          const sel = cursor >= opts.length;
          lines.push([
            { text: sel ? "  ❯ " : "    ", color: T.accent, bold: true },
            { text: opts.length > 0 ? "type your own answer" : "type an answer", color: sel ? T.text : T.subtle, italic: true, bg: sel ? T.selection : undefined },
          ]);
          lines.push([{ text: "    ↑↓ choose · enter confirm" + (opts.length > 0 ? " · or press a number" : ""), color: T.faint }]);
        } else if (answered[qi]) lines.push([{ text: "    → " + answered[qi]!, color: T.muted }]);
      });
      lines.push([]);
      return lines;
    }
    case "note": {
      const color = item.tone === "warning" ? T.warning : T.subtle;
      // A long note folds to its opening words, as a chain folds to its
      // sentence: `covey show` and a background task each write a note as long
      // as a message, and painted whole either one buries the conversation
      // around it. `lead` and `rest` are the text between them, so an open row
      // repeats nothing.
      const { lead, rest } = item.text ? noteFold(item.text) : { lead: "", rest: "" };
      const open = o.expanded.has(item.id);
      // The arrow leads, as it does on a chain row and on a thought, and the
      // dash stays: it is what says the line is covey's own and not prose.
      const mark = rest ? (open ? "  ▾ ─ " : "  ▸ ─ ") : "  ─ ";
      const lines: Line[] = item.text ? wrapSpans(noteLead(mark, lead, !!rest, item.text, color, o.links), w, o.links, 4) : [];
      // `markdownToLines`, not `wrapSpans`: the rest carries the newlines the
      // agent wrote, and `wrapSpans` reads one paragraph. A newline left
      // inside a span is a row Ink paints as several and the layout counts as
      // one, which is what made a shown picture overlap the rows under it.
      if (rest && open) lines.push(...markdownToLines(rest, w - 4, { color, italic: true }, o.links).map((l) => withWrap([{ text: "    " }, ...l], l)));
      // A file covey is showing (#160). The row is the file's name with the
      // daemon's own `/file` link on it: ctrl+click, and it opens in a browser
      // — on the reader's machine, from the daemon's, which is the case a
      // `file://` path cannot serve.
      //
      // `media` marks the row as well (#163), so a plain click paints the
      // picture over the transcript on a terminal that can. The mark is set
      // whether or not this terminal can paint: `app/preview.ts` decides that, and a
      // click that cannot paint says so rather than doing nothing.
      for (const f of item.files ?? []) {
        const link = threadFileUri(item.threadId, f.path, o.links);
        const rows = wrapSpans([{ text: "    ⎘ " }, { text: f.name, color: link ? T.accent : color, link }], w);
        for (const r of rows) r.media = { path: f.path, name: f.name };
        lines.push(...rows);
      }
      lines.push([]);
      return lines;
    }
    case "error": return [...wrapSpans([{ text: "  ✗ " + item.text, color: T.danger }], w, o.links), []];
    case "shell": return renderShell(item, w);
  }
}

/** What covey paints its own way (#331): a shut `covey ask:` turn, and a question covey asks itself. */
function coveyOwn(item: TimelineItem, w: number, o: RenderOpts): Line[] | null {
  if (item.kind === "approval" && item.toolName === "covey admin") return renderCoveyAsk(item, w, o);
  return shutAskTurn(item, w, o);
}

/**
 * A `covey ask:` or `covey check-in:` turn while it is shut (#331): one line that says who asks and
 * what. It is the supervisor's input and not a question for the reader, so its
 * list of choices never shows until the reader opens it. Null for any other item.
 */
function shutAskTurn(item: TimelineItem, w: number, o: RenderOpts): Line[] | null {
  const own = supervisorTurn(item);
  if (!own || o.expanded.has(item.id)) return null;
  return [...wrapSpans([{ text: "  ▸ ", color: T.subtle }, { text: own.name, color: T.system, bold: true }, { text: ` · ${own.lead}`, color: T.muted }], w, undefined, 4), []];
}

/**
 * A question covey asks itself (#331): one plain line, then y and n. The
 * reader heard why in the conversation before it, so the full effect and the
 * raw command fold under the line, and a click on the item opens them.
 */
function renderCoveyAsk(item: ApprovalItem, w: number, o: RenderOpts): Line[] {
  const fold = approvalFold(item)!;
  const pending = item.status === "pending";
  const color = pending ? T.warning : item.status === "allowed" ? T.success : T.subtle;
  const open = o.expanded.has(item.id);
  const lines: Line[] = [
    ...wrapSpans([{ text: "  " }, { text: "⚠", color }, { text: ` ${fold.line}`, color: T.text, bold: pending }, ...(pending ? [] : [{ text: `  ${item.status}`, color }])], w, undefined, 4),
    ...routeLines(item, w),
  ];
  if (pending) lines.push([{ text: "    y", color: T.accent, bold: true }, { text: " yes  ", color: T.muted }, { text: "n", color: T.accent, bold: true }, { text: " no  ", color: T.muted }, { text: open ? "▾ details" : "▸ details", color: T.faint }]);
  if (open) for (const l of fold.details.split("\n").slice(0, 30)) lines.push(...wrapSpans([{ text: "      " + l, color: T.code }], w, o.links, 6));
  lines.push([]);
  return lines;
}

/** The most lines of a `!` command's output the transcript shows. The agent has the rest. */
export const SHELL_SHOWN_LINES = 20;

/**
 * A `!` command, as a block on a darker ground: the command, the tail of
 * what it printed, and how it ended. The ground spans the pane, so the block
 * reads as a terminal and not as anybody's message.
 */
function renderShell(item: ShellRunItem, w: number): Line[] {
  const inner = Math.max(10, w - 4);
  const bg = T.surface;
  const row = (spans: Span[]): Line => {
    const used = spans.reduce((a, sp) => a + width(sp.text), 0);
    return [{ text: "  ", pad: true }, ...spans.map((sp) => ({ ...sp, bg })), { text: " ".repeat(Math.max(0, inner + 2 - used)), bg, pad: true }];
  };
  const lines: Line[] = [];
  for (const l of wrapSpans([{ text: " $ ", color: T.success, bold: true }, { text: item.command, color: T.text, bold: true }], inner)) lines.push(row(l));
  const out = item.output ? item.output.split("\n") : [];
  const hidden = out.length - SHELL_SHOWN_LINES;
  if (hidden > 0 || item.cutLines) lines.push(row([{ text: ` … ${Math.max(0, hidden) + (item.cutLines ?? 0)} earlier lines`, color: T.faint, italic: true }]));
  for (const text of out.slice(-SHELL_SHOWN_LINES)) {
    for (const l of wrapSpans([{ text: " " + text, color: T.code }], inner)) lines.push(row(l));
  }
  lines.push(row([{ text: " " + shellStatus(item), color: shellFailed(item) ? T.warning : T.subtle, italic: true }]));
  lines.push([]);
  return lines;
}

/** The last row of a `!` block: what the command is doing, or how it ended. */
export function shellStatus(item: ShellRunItem): string {
  return shellEnd(item) ?? (item.panel ? "running · ctrl+` shows it" : "running…");
}

/**
 * The `>_` row standing in for a turn's tool calls once the conversation has
 * moved on.
 *
 * Only the *calls* fold — whatever the agent said between them stays where it
 * was, so the turn still reads as prose with one row where the machinery used
 * to be. The row is also the handle that brings them back, so it is drawn open
 * as well as closed; open, the calls follow in their original places rather
 * than bunched underneath it.
 */
/**
 * The row a folded chain of tool calls shows (#149).
 *
 * One sentence saying what the run was for, and what a reader must not have to
 * open the row to learn: how many calls, how long they took, and whether any
 * of them failed. A sentence the daemon's model wrote reads plainly; one the
 * client derived from the calls is dimmer, so a reader can tell the two apart.
 */
export function renderChainHead(row: ChainRow, o: { width: number; links?: LinkContext }): Line[] {
  const w = Math.max(20, o.width);
  const calls = row.items.filter((i) => i.kind === "tool").length;
  const head: Line = [
    { text: "  " },
    { text: row.open ? "▾" : "▸", color: T.subtle },
    { text: " >_ ", color: T.accent },
    { text: row.label, color: row.written ? T.muted : T.subtle, italic: !row.written },
  ];
  head.push({ text: `  ${calls} call${calls === 1 ? "" : "s"}`, color: T.faint });
  if (row.durationMs != null) head.push({ text: `  ${fmtMs(row.durationMs)}`, color: T.faint });
  // A failure and a call still running are the two things worth colour: one
  // says go and look, the other says the sentence is not the final word.
  if (row.failed > 0) head.push({ text: `  ${row.failed} failed`, color: T.danger });
  if (row.running > 0) head.push({ text: `  ${row.running} running`, color: T.working });
  const lines = wrapSpans(head, w, undefined, 4);
  return row.open ? lines : [...lines, []];
}

/**
 * The row that holds what the agent said in the middle of a turn, at
 * `minimal`. The first thing it said and the last one keep their own rows.
 *
 * Shut, it shows the message's opening words: the reader is looking for a
 * paragraph they have already read, and a count of what is hidden gives them
 * nothing to recognise it by.
 */
export function renderSaidHead(row: SaidRow, o: { width: number }): Line[] {
  const more = row.items.length - 1;
  const head: Line = [
    { text: "  " },
    { text: row.open ? "▾" : "▸", color: T.subtle },
    { text: row.open ? " said" : ` ${row.lead}`, color: T.subtle, italic: row.open },
  ];
  // The count names what the row hides, so an open row does not carry one.
  if (more > 0 && !row.open) head.push({ text: `  +${more} more`, color: T.faint });
  const lines = wrapSpans(head, Math.max(20, o.width), undefined, 4);
  return row.open ? lines : [...lines, []];
}

export function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`;
}

export function relTime(iso: string | null): string {
  if (!iso) return "";
  const d = Date.now() - Date.parse(iso);
  if (d < 60_000) return "now";
  if (d < 3_600_000) return `${Math.floor(d / 60000)}m`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h`;
  return `${Math.floor(d / 86_400_000)}d`;
}

/** A note's lead row. A cut lead takes its links from the full text (#276). */
function noteLead(mark: string, lead: string, cut: boolean, full: string, color: string, links?: LinkContext): Span[] {
  const sp: Span = { text: lead, color, italic: true };
  const body = links && cut ? splitAtTargets(sp, cutTargets(lead, full.trim(), links)) : [sp];
  return [{ text: mark, color, italic: true }, ...body];
}

/** `s` in `n` columns, cut at the end with an ellipsis. The cut falls
 *  between grapheme clusters, and a tab is expanded first, because the
 *  result is painted as it is. */
export function truncate(s: string, n: number): string {
  s = expandTabs(s);
  if (width(s) <= n) return s;
  return cutTo(s, n - 1) + "…";
}

/**
 * `s` in `n` columns, keeping both ends and losing the middle.
 *
 * Every notice covey raises reads "what failed: why", and in a bar of one row
 * neither end alone will do. Cut from the end and the reader keeps the
 * repository and never the reason — "could not clone
 * github.com/owner/repo: no co…". Cut from the front and they keep a fix with
 * nothing to apply it to. So both ends stay and the ellipsis sits between
 * them, with the larger share to the back, because the reason is the half a
 * reader acts on (#176).
 */
export function elide(s: string, n: number): string {
  if (n <= 0) return "";
  s = expandTabs(s);
  if (width(s) <= n) return s;
  if (n <= 3) return "…";
  const back = Math.floor((n - 1) * 0.6);
  const front = n - 1 - back;
  const head = cutTo(s, front);
  const gs = graphemes(s);
  let tail = "";
  let tailW = 0;
  for (let i = gs.length - 1; i >= 0; i--) {
    const gw = clusterWidth(gs[i]!);
    if (tailW + gw > back) break;
    tail = gs[i]! + tail;
    tailW += gw;
  }
  return head + "…" + tail;
}

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * The live "something is happening" row, appended while a turn runs.
 *
 * Responses arrive whole rather than token by token, so without this the
 * transcript sits still between sending and the reply landing. It reports the
 * running tool by name when there is one, so you can see what it is doing.
 *
 * `unprompted` says the turn answers no message of the reader's: a background
 * task woke the agent (#156). The row says so, because a thread at work on
 * nothing the reader sent reads as a thread that lost its place.
 */
export function activityLine(o: { tick: number; elapsedMs: number; tools: number; toolActive: boolean; unprompted?: boolean }): Line {
  const spin = SPINNER[o.tick % SPINNER.length]!;
  const line: Line = [
    { text: "  " },
    { text: spin, color: T.working },
    // The running tool already has its own row above; what this adds is which
    // *kind* of work is in flight, since text only lands when it is finished.
    { text: o.toolActive ? " running tool" : " writing response", color: T.muted },
  ];
  if (o.unprompted) line.push({ text: "  ·  a background task woke this", color: T.faint });
  if (o.tools > 0) line.push({ text: `  ·  ${o.tools} tool${o.tools === 1 ? "" : "s"}`, color: T.faint });
  line.push({ text: `  ·  ${fmtMs(o.elapsedMs)}`, color: T.faint });
  line.push({ text: "  esc to interrupt", color: T.faint });
  return line;
}

// ---------------------------------------------------------------------------
// Selection support
// ---------------------------------------------------------------------------

/** The plain text of a rendered line, for copying. */
export function lineText(line: Line): string {
  let s = "";
  for (const sp of line) s += sp.text;
  return s;
}

/** Display column (0-based) → character index, honouring double-width
 *  glyphs. The index is always the start of a grapheme cluster, so a
 *  selection never takes half of one. */
export function colToIndex(line: Line, col: number): number {
  let w = 0;
  let i = 0;
  for (const sp of line) {
    for (const g of graphemes(sp.text)) {
      if (w >= col) return i;
      w += clusterWidth(g);
      i += g.length;
    }
  }
  return i;
}

/** What a click at a display column does to a message that did not send, if anything. */
export function localAt(line: Line, col: number): Span["local"] {
  let w = 0;
  for (const sp of line) {
    const next = w + width(sp.text);
    if (col >= w && col < next) return sp.local;
    w = next;
  }
  return undefined;
}

/** The action under a display column, for alt+click (#277). The same arithmetic as `linkAt`. */
export function actionAt(line: Line, col: number): string | undefined {
  let w = 0;
  for (const sp of line) {
    const next = w + width(sp.text);
    if (col >= w && col < next) return sp.action;
    w = next;
  }
  return undefined;
}

/**
 * The link under a display column, for alt+click.
 *
 * The same column arithmetic as `colToIndex`, because the mouse reports a
 * screen column and the wrap may have cut one link into several spans.
 */
export function linkAt(line: Line, col: number): string | undefined {
  let w = 0;
  for (const sp of line) {
    const next = w + width(sp.text);
    if (col >= w && col < next) return sp.link;
    w = next;
  }
  return undefined;
}

/** Character index → display column, the inverse of `colToIndex`. */
export function indexToCol(line: Line, index: number): number {
  let w = 0;
  let i = 0;
  for (const sp of line) {
    for (const g of graphemes(sp.text)) {
      if (i >= index) return w;
      w += clusterWidth(g);
      i += g.length;
    }
  }
  return w;
}

/**
 * Extract the text covered by a selection, for the clipboard.
 *
 * A row the wrapper broke is joined back to the row after it. The pane width
 * is a property of the screen, not of the message, so the same selection at
 * two different widths has to give the same clipboard text — that is the
 * assertion the whole `Line.wrap` marker exists for.
 */
export function selectedText(
  lines: Line[],
  from: { line: number; col: number },
  to: { line: number; col: number },
): string {
  let out = "";
  for (let i = Math.max(0, from.line); i <= to.line && i < lines.length; i++) {
    const l = lines[i]!;
    const text = lineText(l);
    // A block pushed to the right edge starts with a run of blanks that place
    // it. They are on the screen and never in the message, so a copy starts
    // after them however far into them the drag began.
    const lead = padPrefix(l);
    const a = Math.max(lead, i === from.line ? colToIndex(l, from.col) : 0);
    const b = i === to.line ? colToIndex(l, to.col) : text.length;
    // Lines are padded with background spans to draw blocks; that padding is
    // not content, so it never belongs on the clipboard.
    let piece = text.slice(a, b).replace(/\s+$/, "");
    const wrap = i > from.line ? lines[i - 1]!.wrap : undefined;
    if (i === from.line) {
      // nothing to join to
    } else if (wrap) {
      // A soft break. Whatever indent the renderer put in front of this row is
      // decoration — the wrap already dropped the content's own leading space.
      out += wrap === "space" ? " " : "";
      piece = piece.replace(/^\s+/, "");
    } else out += "\n";
    out += piece;
  }
  // A soft break with nothing after it leaves a space that was never content.
  return out.replace(/ +$/, "");
}

/** How many characters at the head of a line are placement, not content. */
function padPrefix(line: Line): number {
  let n = 0;
  for (const sp of line) {
    if (!sp.pad) break;
    n += sp.text.length;
  }
  return n;
}

/**
 * The word, path or URL under a display column, as a column range.
 *
 * This is what a double-click takes. The boundary lives in `links.ts`, beside
 * the code that already knows what a path looks like.
 */
export function wordRangeAt(line: Line, col: number): { from: number; to: number } {
  const text = lineText(line);
  const { start, end } = wordAt(text, colToIndex(line, col));
  return { from: indexToCol(line, start), to: indexToCol(line, end) };
}

/**
 * The rows that make up one line of content: the row given, plus every row the
 * wrap carried it onto, in both directions.
 *
 * This is what a triple-click takes. The row under the pointer would be the
 * wrong answer for the same reason the copy was wrong — a row is a property of
 * the pane width, and the reader is pointing at a sentence.
 */
export function wrappedRun(lines: Line[], index: number): { from: number; to: number } {
  let from = Math.max(0, Math.min(index, lines.length - 1));
  let to = from;
  while (from > 0 && lines[from - 1]!.wrap) from--;
  while (to < lines.length - 1 && lines[to]!.wrap) to++;
  return { from, to };
}

/** The display width of a whole line, which is also its last column. */
export function lineWidth(line: Line): number {
  let w = 0;
  for (const sp of line) w += width(sp.text);
  return w;
}

/**
 * Paint a selection over characters [from, to) of a line, splitting spans.
 *
 * `fg` replaces the colour of what it covers rather than painting behind it.
 * The palette runs from `#f5f5f5` to `#4a4a4a` and holds a yellow for code, so
 * no single background keeps every tier readable; one foreground does.
 */
export function highlightLine(line: Line, from: number, to: number, bg: string, fg?: string): Line {
  if (to <= from) return line;
  const mark = (sp: Span, text: string): Span => (fg ? { ...sp, text, bg, color: fg, dim: false } : { ...sp, text, bg });
  const out: Line = [];
  let i = 0;
  for (const sp of line) {
    const start = i;
    const end = i + sp.text.length;
    i = end;
    if (end <= from || start >= to) { out.push(sp); continue; }
    const a = Math.max(from, start) - start;
    const b = Math.min(to, end) - start;
    if (a > 0) out.push({ ...sp, text: sp.text.slice(0, a) });
    out.push(mark(sp, sp.text.slice(a, b)));
    if (b < sp.text.length) out.push({ ...sp, text: sp.text.slice(b) });
  }
  return out;
}

/** Render a unified patch to coloured lines. */
export function diffToLines(patch: string, w: number): Line[] {
  const out: Line[] = [];
  if (!patch.trim()) return [[{ text: "  no changes", color: T.subtle, italic: true }]];
  for (const raw of patch.split("\n")) {
    const line = truncate(raw, w);
    if (raw.startsWith("diff --git")) {
      const m = raw.match(/ b\/(.+)$/);
      out.push([]);
      out.push([{ text: " " + (m?.[1] ?? raw) + " ", color: T.text, bold: true, bg: T.surfaceAlt }]);
    } else if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("index ") || raw.startsWith("new file") || raw.startsWith("deleted file") || raw.startsWith("similarity") || raw.startsWith("rename ")) {
      continue;
    } else if (raw.startsWith("@@")) {
      out.push([{ text: line, color: T.info }]);
    } else if (raw.startsWith("+")) {
      out.push([{ text: padTo(line, w), color: T.diffAdd, bg: T.diffAddBg }]);
    } else if (raw.startsWith("-")) {
      out.push([{ text: padTo(line, w), color: T.diffDel, bg: T.diffDelBg }]);
    } else {
      out.push([{ text: line, color: T.muted }]);
    }
  }
  return out;
}

/**
 * Lines already rendered for a timeline item, so that one item changing does
 * not cost the other two hundred.
 *
 * A screenful of transcript is a couple of hundred items and four hundred
 * lines, and laying it out is about ten milliseconds on a small machine —
 * which the client used to spend again in full every time any one of those
 * items changed. During a streamed reply that is sixteen times a second, for a
 * single item's worth of new text.
 *
 * An item is its own cache key. The daemon re-sends an item whole whenever it
 * changes — there is no delta channel, which is exactly what makes this sound
 * — so a new object is a new value, and identity is an exact test where a
 * hand-rolled signature would be a guess that goes stale the next time
 * `renderItem` learns to read another field.
 *
 * `renderItem` reads four things that are not on the item: the width, the
 * link context, the palette, and whether the item is unfolded. The first three
 * empty the cache when they move; the fourth is kept per item.
 *
 * A `question` item is never cached. It is the one kind rendered from state
 * the item does not carry — which option the cursor sits on, what has been
 * answered so far — and there is at most one open at a time.
 */
export class ItemLines {
  private width = -1;
  private links: LinkContext | undefined;
  /** The palette the held lines were painted in. An item does not change when
   *  the reader picks another theme, so this is what says the colours did. */
  private theme = -1;
  private cached = new Map<string, { item: TimelineItem; open: boolean; lines: Line[] }>();

  /** `renderItem`, but only once per version of an item. */
  render(item: TimelineItem, o: RenderOpts): Line[] {
    if (o.width !== this.width || o.links !== this.links || themeGeneration() !== this.theme) {
      this.width = o.width;
      this.links = o.links;
      this.theme = themeGeneration();
      this.cached.clear();
    }
    if (item.kind === "question") return renderItem(item, o);
    const open = o.expanded.has(item.id);
    const hit = this.cached.get(item.id);
    if (hit && hit.item === item && hit.open === open) return hit.lines;
    const lines = renderItem(item, o);
    this.cached.set(item.id, { item, open, lines });
    return lines;
  }

  /**
   * Forget what the transcript no longer holds — the thread the reader just
   * left. Without it a client open for a day keeps every item it ever painted.
   * Unconditional rather than guarded on a size that could rise for ever: this
   * is a few hundred map lookups against a layout that costs milliseconds.
   */
  prune(items: Map<string, TimelineItem>) {
    for (const id of this.cached.keys()) if (!items.has(id)) this.cached.delete(id);
  }

  /** How many items are held, for a test. */
  get size() { return this.cached.size; }
}

/** The line under a request that went to the supervisor first (#54). */
function routeLines(item: ApprovalItem | QuestionItem, w: number): Line[] {
  const text = item.status === "pending" ? askRouteLabel(item.route) : null;
  return text ? wrapSpans([{ text: "    " + text, color: item.route?.state === "escalated" ? T.warning : T.faint }], w) : [];
}
