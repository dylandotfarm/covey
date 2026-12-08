import { type MouseEvent, copyToClipboard, wheelDelta, countClick } from "../mouse.js";
import { type Selection, selectionBounds, paneOf, secretPanelKeys } from "../store.js";
import { lineWidth, truncate, type Line, selectedText, wordRangeAt, wrappedRun, linkAt, actionAt, localAt } from "../lines.js";
import { clickAction } from "./actionLink.js";
import { editSend } from "./composer.js";
import { openCommand } from "../links.js";
import { spawn } from "node:child_process";
import { filterOptions } from "../components/Overlay.js";
import { SIDEBAR_W, OPEN_GESTURE } from "./shared.js";
import { sidebarTop, rowAtScreenRow } from "../sidebar.js";
import type { AppCtx } from "./model.js";
import { activateRow } from "./palette.js";
import { openMediaPreview } from "./preview.js";
import { menuHeight } from "../composerMenu.js";
import { composerLines, composerSelectedText, editorWindow } from "../composerSelection.js";

/** Screen row (1-based) of the sidebar list's first line: below the title. */
const SIDEBAR_TOP = 2;

/**
 * How often a selection drag held past the edge of a pane scrolls one row.
 *
 * A terminal reports the mouse only while it moves. Hold the pointer still
 * below the bottom edge and no further event arrives, so the scroll has to
 * come from a timer rather than from the drag. 60 ms is about sixteen rows a
 * second: quick enough to cross a screen while the hand waits, slow enough to
 * stop where the reader means it to.
 */
export const DRAG_SCROLL_MS = 60;

/**
 * Where the composer paints the draft: the screen row of its first painted
 * row, the index of that row in the draft, and how many rows are painted.
 *
 * `null` when the composer paints no draft: a question or an approval holds
 * the box, or the draft is empty and the box holds the placeholder.
 */
export function composerBox(app: AppCtx): { top: number; first: number; shown: number } | null {
  const { TRANSCRIPT_TOP, caret, draft, editorRows, maxEditorRows, menu, pending, transcriptH } = app;
  if (pending || draft.length === 0 || editorRows.length === 0) return null;
  // The prefix menu sits above the box, and the box has a border row.
  const top = TRANSCRIPT_TOP + transcriptH + (menu ? menuHeight(menu) : 0) + 1;
  const first = editorWindow(editorRows, caret, maxEditorRows);
  return { top, first, shown: Math.min(maxEditorRows, editorRows.length - first) };
}

/** Map a screen cell to a line index + column inside a line-based pane.
 *  `forcePane` clamps a drag to the pane it started in — that is what keeps a
 *  selection from leaking into the sidebar. */
export function hitTest(app: AppCtx, ev: MouseEvent, forcePane?: Selection["pane"]): { pane: Selection["pane"]; line: number; col: number; exact: boolean } | null {
  const { TRANSCRIPT_TOP, diffLines, layout, mainX0, pane, scrollFromBottom, state, terminalLines, transcriptH } = app;
  // The pane the keyboard is in, never a second reading of the same state:
  // a hit test that answered `diff` while the shell held the keys made a drag
  // select out of the pane the reader was not in.
  const selPane: Selection["pane"] = forcePane ?? (pane === "diff" ? "diff" : pane === "terminal" ? "terminal" : "transcript");
  const rowInBox = ev.row - TRANSCRIPT_TOP;
  const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
  if (selPane === "composer") {
    const box = composerBox(app);
    if (!box) return null;
    const row = ev.row - box.top;
    const line = clamp(box.first + row, box.first, box.first + box.shown - 1);
    // The box has a border column and one column of padding before the text:
    // `borderStyle` and `paddingX={1}` in `components/Composer.tsx`. Change
    // the 2 here with that box, and `composerSelect.test.ts` holds the two.
    return { pane: selPane, line, col: Math.max(0, ev.col - 1 - mainX0 - 2), exact: row >= 0 && row < box.shown };
  }
  if (selPane === "terminal") {
    if (!state.terminal || terminalLines.length === 0) return null;
    // One header row above and one prompt row below, and the log is painted
    // flush to the *bottom* of what is between them, so a short log has its
    // padding above it. `TerminalPanel` works the slice out the same way;
    // these two numbers are the one thing the pane and the hit test share.
    const bodyH = Math.max(1, transcriptH - 2);
    const maxScroll = Math.max(0, terminalLines.length - bodyH);
    const start = Math.max(0, Math.min(maxScroll, maxScroll - state.terminal.scroll));
    const shown = Math.min(bodyH, terminalLines.length - start);
    const pad = Math.max(0, bodyH - shown);
    const row = rowInBox - 1 - pad;
    const line = clamp(start + row, start, Math.max(start, start + shown - 1));
    return { pane: selPane, line, col: Math.max(0, ev.col - 1 - mainX0 - 1), exact: row >= 0 && row < shown };
  }
  if (selPane === "diff") {
    if (!state.diffView || diffLines.length === 0) return null;
    const bodyH = Math.max(1, transcriptH - 2);
    const start = Math.min(state.diffView.scroll, Math.max(0, diffLines.length - bodyH));
    // DiffPanel has a 2-row header and paddingX={1}
    const line = clamp(start + (rowInBox - 2), 0, diffLines.length - 1);
    return { pane: selPane, line, col: Math.max(0, ev.col - 1 - mainX0 - 1), exact: true };
  }
  if (layout.lines.length === 0) return null;
  const end = Math.max(0, layout.lines.length - scrollFromBottom);
  const start = Math.max(0, end - transcriptH);
  const pad = Math.max(0, transcriptH - (end - start));
  const line = clamp(start + (rowInBox - pad), start, Math.max(start, end - 1));
  // A short transcript is painted flush to the bottom; rows above it are
  // empty padding, and clamping them onto the first line is fine for a drag
  // but must not count as having clicked that line.
  return { pane: selPane, line, col: Math.max(0, ev.col - 1 - mainX0), exact: rowInBox >= pad && start + (rowInBox - pad) < end };
}

// ---- a drag held past the edge --------------------------------------------

export function stopDragScroll(app: AppCtx) {
  const { dragScroll } = app;
  if (!dragScroll.current) return;
  clearInterval(dragScroll.current.timer);
  dragScroll.current = null;
}

/**
 * One row of drag scrolling, with the selection following the edge that the
 * scroll uncovers.
 *
 * Reads the store rather than `state`: the timer outlives the render that
 * started it, and `state` is that render's snapshot. `Selection` is anchored
 * to line indices rather than screen rows, so the part already selected does
 * not move while the rows under it do.
 */
export function dragScrollStep(app: AppCtx, dir: number) {
  const { diffLines, layout, liveScroll, scrollTo, store, terminalLines, transcriptH } = app;
  const live = store.getState();
  const sel = live.selection;
  if (!sel?.dragging) { stopDragScroll(app); return; }
  if (sel.pane === "terminal") {
    const bodyH = Math.max(1, transcriptH - 2);
    const max = Math.max(0, terminalLines.length - bodyH);
    // The panel stores its scroll from the bottom, like the transcript, so
    // the sign flips here as it does there.
    const next = Math.max(0, Math.min(max, (live.terminal?.scroll ?? 0) - dir));
    store.setTerminalScroll(next);
    const first = Math.max(0, max - next);
    const line = dir < 0 ? first : Math.min(Math.max(0, terminalLines.length - 1), first + bodyH - 1);
    store.extendSelection(line, dir < 0 ? 0 : lineWidth(terminalLines[line] ?? []));
    return;
  }
  if (sel.pane === "diff") {
    const bodyH = Math.max(1, transcriptH - 2);
    const max = Math.max(0, diffLines.length - bodyH);
    const next = Math.max(0, Math.min(max, (live.diffView?.scroll ?? 0) + dir));
    store.setDiffScroll(next);
    const line = dir < 0 ? next : Math.min(Math.max(0, diffLines.length - 1), next + bodyH - 1);
    store.extendSelection(line, dir < 0 ? 0 : lineWidth(diffLines[line] ?? []));
    return;
  }
  // The transcript stores its scroll from the *bottom*, so the sign flips.
  const max = Math.max(0, layout.lines.length - transcriptH);
  const next = Math.max(0, Math.min(max, liveScroll(live) - dir));
  scrollTo(next);
  const end = Math.max(0, layout.lines.length - next);
  const start = Math.max(0, end - transcriptH);
  const line = dir < 0 ? start : Math.max(start, end - 1);
  store.extendSelection(line, dir < 0 ? 0 : lineWidth(layout.lines[line] ?? []));
  if (dir < 0 && next >= max && live.view?.hasMore) void store.loadOlder();
}

export function startDragScroll(app: AppCtx, dir: number) {
  const { dragScroll, dragStep } = app;
  if (dragScroll.current?.dir === dir) return;
  stopDragScroll(app);
  // Move at once. The event that carried the pointer past the edge should
  // not wait a whole tick for its first row.
  dragScrollStep(app, dir);
  dragScroll.current = { dir, timer: setInterval(() => dragStep.current(dir), DRAG_SCROLL_MS) };
}

/**
 * Open what the pointer is on: reveal a file in the file manager, or send a
 * URL to the browser.
 *
 * alt+click and ctrl+click, because an SGR mouse report has a bit for each
 * of those and none for cmd, and shift is the escape hatch that gives the
 * terminal its own selection back. The reader's gesture is cmd+click, which
 * the terminal answers over OSC 8 and covey never sees; this is the route
 * for a terminal that knows no OSC 8.
 */
export function openLink(app: AppCtx, uri: string) {
  const { store } = app;
  const cmd = openCommand(uri, process.platform);
  try {
    // No shell: the URI comes out of the transcript, so it must never be
    // read as a command line.
    const child = spawn(cmd.cmd, cmd.args, { detached: true, stdio: "ignore" });
    child.on("error", () => store.notify(`could not run ${cmd.cmd}`, "error"));
    child.unref();
    store.notify(uri.startsWith("file://") ? `revealed ${truncate(decodeURIComponent(uri.slice(7)), 60)}` : `opened ${truncate(uri, 60)}`, "success");
  } catch {
    store.notify(`could not run ${cmd.cmd}`, "error");
  }
}

/** The rows of one pane, so a selection made in it is read back from it. */
export function linesOf(app: AppCtx, pane: Selection["pane"]): Line[] {
  const { diffLines, editorRows, layout, terminalLines } = app;
  if (pane === "composer") return composerLines(editorRows);
  return pane === "diff" ? diffLines : pane === "terminal" ? terminalLines : layout.lines;
}

/** Copy a selection. The caller passes the one it just made, because
 *  `state` is the last render's snapshot and does not hold it yet. */
export function copySelection(app: AppCtx, selection: Selection | null = app.state.selection) {
  const { stdout, store } = app;
  const sel = selection;
  if (!sel) return;
  const { from, to } = selectionBounds(sel);
  // The draft is the reader's own text, so a copy from it is a slice of it,
  // with every space and newline as the reader typed it.
  const text = sel.pane === "composer"
    ? composerSelectedText(app.draft, app.editorRows, from, to)
    : selectedText(linesOf(app, sel.pane), from, to);
  if (!text.trim()) return;
  // The app's own stream, not `process.stdout`: it is the one ink owns, and
  // in a test it is the one the harness can read.
  copyToClipboard(text, stdout);
  const n = text.split("\n").length;
  store.notify(`copied ${n} line${n === 1 ? "" : "s"}`, "success");
}

/**
 * What a double or a triple click takes.
 *
 * Double takes the word under the pointer, where a "word" includes a path:
 * `packages/tui/src/lines.ts:439` is the thing a reader wants, and a
 * boundary that stopped at `/` or `.` would make the gesture useless for the
 * case it is most wanted.
 *
 * Triple takes the whole wrapped run rather than the row under the pointer.
 * A row is a property of the pane width — the same sentence is three rows in
 * a narrow pane and one in a wide one — so the row would be the wrong unit
 * for the same reason the copy used to be wrong.
 */
export function selectByClickCount(app: AppCtx, hit: { pane: Selection["pane"]; line: number; col: number }, count: number) {
  const { store } = app;
  const lines = linesOf(app, hit.pane);
  const line = lines[hit.line];
  if (!line) return;
  let anchor: Selection["anchor"];
  let head: Selection["head"];
  if (count === 2) {
    const word = wordRangeAt(line, hit.col);
    if (word.to <= word.from) return;
    anchor = { line: hit.line, col: word.from };
    head = { line: hit.line, col: word.to };
  } else {
    const run = wrappedRun(lines, hit.line);
    anchor = { line: run.from, col: 0 };
    head = { line: run.to, col: lineWidth(lines[run.to]!) };
  }
  store.setSelection(hit.pane, anchor, head);
  copySelection(app, { pane: hit.pane, anchor, head, dragging: false });
}

/**
 * Scroll whatever is on screen: the diff panel or the shell when one of them
 * is open, otherwise the transcript. Positive moves towards the newest line;
 * the huge steps g/G send clamp to the ends. The transcript and the shell
 * store their scroll from the *bottom*, so the sign flips for those two.
 */
export function scrollPane(app: AppCtx, lines: number) {
  const { diffLines, layout, liveScroll, scrollTo, store, summaryRow, terminalLines, transcriptH } = app;
  // The live state, not the render snapshot: a held key arrives as one
  // batched chunk and is replayed key by key, so each repeat has to measure
  // from the one before it. `store.set` writes and notifies synchronously,
  // so `getState()` is already the result of the last repeat.
  const live = store.getState();
  const livePane = paneOf(live, !!summaryRow);
  if (livePane === "diff") {
    const max = Math.max(0, diffLines.length - Math.max(1, transcriptH - 2));
    store.setDiffScroll(Math.max(0, Math.min(max, live.diffView!.scroll + lines)));
    return;
  }
  if (livePane === "terminal") {
    const max = Math.max(0, terminalLines.length - Math.max(1, transcriptH - 2));
    store.setTerminalScroll(Math.max(0, Math.min(max, live.terminal!.scroll - lines)));
    return;
  }
  const max = Math.max(0, layout.lines.length - transcriptH);
  const next = Math.max(0, Math.min(max, liveScroll(live) - lines));
  scrollTo(next);
  if (lines < 0 && next >= max && live.view?.hasMore) void store.loadOlder();
}

/** Fold or unfold the most recent tool call or thinking block. */
export function expandLastTool(app: AppCtx) {
  const { state, store } = app;
  const items = [...(state.view?.items.values() ?? [])].filter((i) => i.kind === "tool" || i.kind === "thinking").sort((a, b) => b.seq - a.seq);
  if (items[0]) store.toggleItem(items[0].id);
}

/**
 * A wheel notch over an overlay moves that list, and only that list.
 *
 * The list is windowed on its own cursor, so moving the cursor is what
 * scrolling means here. Nothing is opened by it: an overlay row is picked
 * with enter, never by arriving on it.
 */
export function scrollOverlay(app: AppCtx, ev: MouseEvent) {
  const { ovFilter, setOvCursor, state, transcriptH } = app;
  const ov = state.overlay;
  if (!ov) return;
  const rows = ov.kind === "pick" ? filterOptions(ov.options, ovFilter).length
    : ov.kind === "secrets" ? secretPanelKeys(state, ov).length : 0;
  if (rows === 0) return;
  const delta = wheelDelta(ev, Math.floor(transcriptH / 2));
  if (delta === 0) return;
  // A notch up goes towards the first row, which is the lower index.
  setOvCursor((c) => Math.max(0, Math.min(rows - 1, c - delta)));
}

/** A wheel notch outside an overlay: the sidebar window, or the open pane. */
function handleWheel(app: AppCtx, ev: MouseEvent, inSidebar: boolean) {
  const { allCells, cursor, layout, liveScroll, scrollTo, setSidebarTopLine, sidebarH, store, summaryRow, terminalLines, transcriptH } = app;
  // One row a notch, alt for half a page. 0 is a sideways notch, which
  // nothing here scrolls; it must not load older lines either, so leave
  // before any of that.
  const delta = wheelDelta(ev, Math.floor(transcriptH / 2));
  if (delta === 0) return;
  // The sidebar has a window of its own, so a notch over it moves that
  // window and nothing else. The cursor stays where it is: the cursor
  // opens the thread it lands on, and a scroll must never change what is
  // open. That is why the sidebar answered the wheel not at all until it
  // had a window — the notch had nowhere to go but the cursor.
  //
  // A sidebar with nothing to scroll does not swallow the notch. The tree
  // fits the screen for most readers, and a notch that did nothing there
  // would be worse than the conversation scrolling, which is what a notch
  // anywhere else in the terminal does.
  //
  // A notch does not call `setFocus`. Scrolling is not a click.
  if (inSidebar && allCells.length > sidebarH) {
    // Functional, for the reason every other notch reads from the store:
    // a chunk holds several notches and is replayed one at a time, and
    // `sidebarTopLine` is the last render's snapshot, which does not move
    // inside the loop. A notch up goes towards the first row.
    // Half of *this* pane for the modifier, not half of the transcript:
    // the two panes are different heights and a page is a page of what is
    // under the pointer.
    const step = wheelDelta(ev, Math.floor(sidebarH / 2));
    setSidebarTopLine((top) => sidebarTop(allCells, cursor, sidebarH, top - step, false));
    return;
  }
  // Where the pointer is does not otherwise choose the target: a scroll
  // anywhere in the terminal scrolls the conversation that is open.
  // Scrolling is how you move inside what you are reading, and it must
  // never move you between things to read.
  //
  // Same rule as `scrollPane`: a chunk holds several notches and is
  // replayed one at a time, so every notch measures from the store rather
  // than from `state`, which is the last render's snapshot and does not
  // move inside the loop. Read the snapshot and five notches move one row.
  const live = store.getState();
  const livePane = paneOf(live, !!summaryRow);
  if (livePane === "diff") return store.setDiffScroll(live.diffView!.scroll - delta);
  if (livePane === "terminal") {
    const max = Math.max(0, terminalLines.length - Math.max(1, transcriptH - 2));
    return store.setTerminalScroll(Math.max(0, Math.min(max, live.terminal!.scroll + delta)));
  }
  const max = Math.max(0, layout.lines.length - transcriptH);
  const next = Math.min(max, Math.max(0, liveScroll(live) + delta));
  scrollTo(next);
  if (next >= max && live.view?.hasMore) void store.loadOlder();
}

/**
 * A press outside an overlay: a sidebar row, the transcript, or the composer.
 *
 * Text selection covers the transcript, the diff, the shell and the composer
 * (#3). Two panes have none, on purpose:
 *
 * - The sidebar. A press there opens what is under it, so a drag would always
 *   open a thread first, and the titles are cut to the width of the column, so
 *   a copy would give the reader a part of a title. The summary pane and the
 *   transcript hold the same names in full.
 * - The summary pane. It is built from Ink boxes, not from `Line[]`, so it
 *   has no line index to anchor a selection to. Its text is counts and names
 *   that the sidebar and the transcript already show, and shift+drag gives the
 *   terminal's own selection there.
 */
function handlePress(app: AppCtx, ev: MouseEvent, inSidebar: boolean, inTranscript: boolean) {
  const { cells, clickRun, pointCursor, pressedLine, rows, store } = app;
  stopDragScroll(app);
  store.clearSelection();
  pressedLine.current = null;
  const run = countClick(clickRun.current, ev, Date.now());
  clickRun.current = run;
  if (inSidebar) {
    // Sidebar rows are chrome, not content: a click does what the keyboard
    // would — move the cursor there and activate the row — instead of
    // starting a text selection.
    store.setFocus("sidebar");
    // The header is the covey title row, which is row zero (#247).
    const idx = ev.row === SIDEBAR_TOP - 1 ? 0 : rowAtScreenRow(cells, ev.row, SIDEBAR_TOP + app.panel.length);
    if (idx == null) return;
    pointCursor(idx);
    activateRow(app, rows[idx]);
    return;
  }
  if (inTranscript) return pressTranscript(app, ev, run);
  store.setFocus("composer");
  // Below the transcript is the composer. A press on the draft starts a
  // selection there, and a second or a third press takes a word or a line.
  const hit = hitTest(app, ev, "composer");
  if (!hit?.exact) return;
  if (run.count >= 2) return selectByClickCount(app, hit, run.count);
  store.beginSelection(hit.pane, hit.line, hit.col);
}

/** A press in the transcript: open a link, select by click count, or start a selection. */
function pressTranscript(app: AppCtx, ev: MouseEvent, run: ReturnType<typeof countClick>) {
  const { layout, pressedLine, state, store, termOpen } = app;
  store.setFocus("composer");
  const hit = hitTest(app, ev);
  // The mark under a message that did not send: a plain click sends it
  // again, or puts it back in the composer. It is covey's own text, so the
  // click is not a selection.
  const local = hit?.exact && run.count === 1 && !state.diffView && !termOpen ? localAt(layout.lines[hit.line] ?? [], hit.col) : undefined;
  if (local) { if (local.act === "retry") store.retrySend(local.turnId); else editSend(app, local.turnId); return; }
  if (hit?.exact && (ev.alt || ev.ctrl) && !state.diffView && !termOpen) {
    // An action link runs on this gesture and asks first (#277). It is never
    // a plain click: a plain click selects, and a link the reader only meant
    // to point at must not run anything.
    const action = actionAt(layout.lines[hit.line] ?? [], hit.col);
    if (action) return clickAction(app, action);
    const uri = linkAt(layout.lines[hit.line] ?? [], hit.col);
    // A modified click that lands on no link starts no selection
    // either: it asked to open something, and nothing was there.
    if (uri) openLink(app, uri);
    else store.notify(`no link here — ${OPEN_GESTURE} a path or a URL`);
    return;
  }
  // A plain click selects, and says what the reader had to hold. The
  // terminal keeps cmd for itself, so a reader who clicks a #N and
  // sees nothing happen has no other way to learn the gesture.
  //
  // The words, not the target: the notice shares its row with the title
  // bar, which already crowds it below about 94 columns (#87), and the
  // reader is pointing at the target as they read this.
  // A row `covey show` drew answers a plain click with the picture, so
  // naming the browser route there would teach a gesture the reader did
  // not need. The row keeps the link, and ctrl+click still takes it.
  if (hit?.exact && run.count === 1 && !state.diffView && !termOpen && !layout.media.has(hit.line)) {
    if (actionAt(layout.lines[hit.line] ?? [], hit.col)) store.notify("alt+click to run this action");
    const uri = linkAt(layout.lines[hit.line] ?? [], hit.col);
    if (uri) store.notify(`${OPEN_GESTURE} to ${uri.startsWith("file://") ? "reveal this file" : "open this link"}`);
  }
  // A second or a third press selects instead of starting a drag, and
  // must not fold what the first press already toggled underneath it.
  if (hit?.exact && run.count >= 2) return selectByClickCount(app, hit, run.count);
  pressedLine.current = hit?.exact ? hit.line : null;
  if (hit) store.beginSelection(hit.pane, hit.line, hit.col);
}

/** A drag: extend the selection, or scroll when the pointer is past an edge. */
function handleDrag(app: AppCtx, ev: MouseEvent) {
  const { TRANSCRIPT_TOP, store, transcriptH } = app;
  // The store, not `state`: a press and the drag after it can arrive in
  // one chunk, and `state` is the snapshot from before either of them.
  const sel = store.getState().selection;
  if (!sel) { stopDragScroll(app); return; }
  // The composer's window follows the caret, not the pointer, so a drag
  // there stops at the rows on the screen and never scrolls.
  if (sel.pane === "composer") {
    const hit = hitTest(app, ev, "composer");
    if (hit) store.extendSelection(hit.line, hit.col);
    return;
  }
  // Past the top or the bottom edge the drag scrolls instead of pointing.
  // A selection that could not leave the screen was most of the reason
  // selecting anything longer than a paragraph was not worth trying.
  const above = ev.row < TRANSCRIPT_TOP;
  const below = ev.row >= TRANSCRIPT_TOP + transcriptH;
  if (above || below) return startDragScroll(app, above ? -1 : 1);
  stopDragScroll(app);
  const hit = hitTest(app, ev, sel.pane);
  if (hit) store.extendSelection(hit.line, hit.col);
}

/** A release: end a drag selection, or treat a press and release on one row as a click. */
function handleRelease(app: AppCtx) {
  const { layout, mediaRefs, mediaRows, pressedLine, state, store, termOpen } = app;
  // The button is up, so nothing is dragging any more. This is the leak:
  // a release outside the pane used to leave the timer running.
  stopDragScroll(app);
  const line = pressedLine.current;
  pressedLine.current = null;
  // Same rule again. A quick click arrives as one chunk, so at this point
  // `state.selection` is still null and the selection the press just made
  // would never be ended — leaving an empty one behind for ever.
  const sel = store.getState().selection;
  if (sel?.dragging && store.endSelection()) { copySelection(app, sel); return; }
  // Press and release on the same spot is a click, not a drag: on a row
  // that folds something — a `>_` group, a tool call, a thought — it does
  // what the keyboard would.
  if (line != null && !state.diffView && !termOpen) {
    // A file row comes first: it is the one row of a note that is not the
    // fold, and a plain click there asked for the picture. The whole list
    // goes with it, so the arrow keys can walk on from whichever was hit.
    const at = mediaRows.findIndex(([ln]) => ln === line);
    if (at >= 0) return openMediaPreview(app, mediaRefs, at);
    const id = layout.toggles.get(line);
    if (id) store.toggleItem(id);
  }
}

export function handleMouse(app: AppCtx, ev: MouseEvent) {
  const { TRANSCRIPT_TOP, sidebarVisible, state, store, transcriptH } = app;
  // An overlay covers the screen, so the conversation behind it is not what
  // the pointer is on. The wheel still means something there; nothing else
  // does.
  if (state.overlay) {
    if (ev.kind === "wheel") scrollOverlay(app, ev);
    // A preview is one picture and nothing to point at, so a press anywhere
    // shuts it — the gesture that opened it, used again.
    else if (ev.kind === "press" && state.overlay.kind === "media") store.setOverlay(null);
    return;
  }
  const inSidebar = sidebarVisible && ev.col <= SIDEBAR_W;
  const inTranscript = ev.row >= TRANSCRIPT_TOP && ev.row < TRANSCRIPT_TOP + transcriptH && !inSidebar;

  if (ev.kind === "wheel") return handleWheel(app, ev, inSidebar);
  if (ev.kind === "press") return handlePress(app, ev, inSidebar, inTranscript);
  if (ev.kind === "drag") return handleDrag(app, ev);
  if (ev.kind === "release") return handleRelease(app);
}
