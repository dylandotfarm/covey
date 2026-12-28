/**
 * The model of the client's one screen: the state, the layout, and the
 * setters every handler in `src/app` reads. `useAppModel` builds it once per
 * render, and a handler reads the model of the render that made it.
 */
import type { Store } from "../store.js";
import { useSyncExternalStore, useState, useEffect, useRef, useMemo } from "react";
import { useApp, useStdout, type Key } from "ink";
import { type CellSize, ASSUMED_CELL, graphicsEnabled, CELL_SIZE_QUERY, kittyDelete } from "../media.js";
import * as Ed from "../editor.js";
import { type HistoryWalk } from "../history.js";
import { type ClickRun } from "../mouse.js";
import { openSetupPick } from "./setup.js";
import { chatRow, sidebarRows, isLoopbackUrl, type MediaRef, type AppState, isMachinesRowKey, type PickOption, type SidebarRow, previewPage, type Pane, paneOf, runPaneSize } from "../store.js";
import { cursorIndex, sidebarCells, sidebarTop, sidebarWindow } from "../sidebar.js";
import { panelsFor } from "../panelRows.js";
import { SIDEBAR_W } from "./shared.js";
import { commandToken, commandMenu, LOCAL_COMMANDS, commandRows } from "../commands.js";
import { mentionAt, mentionDir, filterEntries, mentionLeaf, entryRows } from "../mentions.js";
import { type MenuView, menuHeight } from "../composerMenu.js";
import { fleetOf, forgeForms, liveActions, projectPool, referenceForms, type LocalMessage } from "@covey/client";
import type { ForgeLinks } from "@covey/protocol";
import { httpBaseFor, type LinkContext } from "../links.js";
import { ItemLines, activityLine, diffToLines } from "../lines.js";
import { themeGeneration } from "../theme.js";
import { layoutTranscript } from "../components/Transcript.js";

/** No local messages, as one list, so the layout memo sees no change. */
const NO_LOCALS: readonly LocalMessage[] = [];
import { resolveScroll, anchorAt } from "../scroll.js";

/**
 * How long covey waits after a resize before it asks the cell size again.
 *
 * A window dragged by its corner resizes tens of times, and a question per
 * resize is an answer per resize on stdin. Long enough that a drag asks once
 * when the hand stops, short enough that nothing could open a preview first.
 */
const CELL_SIZE_DELAY_MS = 250;

/**
 * How long the sidebar cursor has to sit still before the thread under it is
 * opened. Long enough that holding ↓ through a list costs one subscription
 * rather than one per row, short enough that a deliberate move feels immediate.
 */
const PREVIEW_MS = 120;

/** Where the last pasted chunk left the draft, and when (see `pasteSeam`). */
export type PasteSeam = { at: number; value: string; caret: number; chip?: { from: Ed.EditState; raw: string } };

/** The store, the terminal it paints into, and the size of one cell. */
function useScreen(store: Store) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
  useEffect(() => {
    const on = () => setSize({ cols: stdout.columns || 100, rows: stdout.rows || 30 });
    stdout.on("resize", on);
    return () => { stdout.off("resize", on); };
  }, [stdout]);

  /**
   * How big one cell is, in pixels, which is the whole of what keeps a preview
   * from being stretched (#163). A ref and not state: nothing on the screen
   * changes when the answer lands, and only the next preview reads it.
   */
  const cellSize = useRef<CellSize>(ASSUMED_CELL);
  useEffect(() => {
    // Asked again after a resize, because the reader may have changed the font
    // size — which moves the cell and leaves the grid where it was. Asked once
    // the resize stops, for the reason `CELL_SIZE_DELAY_MS` gives.
    if (!graphicsEnabled()) return;
    const timer = setTimeout(() => stdout.write(CELL_SIZE_QUERY), CELL_SIZE_DELAY_MS);
    timer.unref?.();
    return () => { clearTimeout(timer); };
  }, [stdout, size.cols, size.rows]);
  return { state, exit, stdout, size, setSize, cellSize };
}

type M1 = ReturnType<typeof useScreen> & { store: Store };

/** The sidebar cursor and window, and the overlay's cursor and field. */
function useOverlayState(m: M1) {
  /**
   * The sidebar cursor is a row key, not an index. The tree re-sorts under it
   * — a turn on any machine moves its thread to the top of its project — and
   * an index would then point at a different thread than it did a moment ago,
   * with the preview opening a conversation nobody asked for.
   */
  const [cursorKey, setCursorKey] = useState("");
  /** The index that key was on, for when the row it names goes away. */
  // One, not zero: row zero is the covey title row (#247), and a client that
  // starts should start on the first project, where it always has.
  const lastCursor = useRef(1);
  /**
   * The first line of the sidebar on screen: the reader's own window over the
   * tree.
   *
   * The sidebar used to have no window but the cursor — it centred the list on
   * whatever the cursor was on — so a click re-centred the tree under the hand
   * that clicked it, and the wheel could not touch it at all, because moving
   * the cursor opens the thread it lands on. This is the window, and the
   * cursor pulls it only when the cursor itself moves (`sidebarTop`).
   */
  const [sidebarTopLine, setSidebarTopLine] = useState(0);
  const [ovCursor, setOvCursor] = useState(0);
  const [ovFilter, paintFilter] = useState("");
  /**
   * What the overlay's field holds *now*, which is not always what the last
   * paint showed (#128).
   *
   * Ink gives `useInput` a whole paste in one call, and App replays it
   * character by character, so every character queues a state update against
   * one render. A handler that ran inside that batch and read `ovFilter` read
   * the text the paste started from — usually the empty string — and a paste
   * that submitted dropped what the reader pasted without a word.
   *
   * So: write both, read this one to decide and the state to paint.
   */
  const ovFilterRef = useRef("");
  const setOvFilter = (next: string | ((f: string) => string)) => {
    ovFilterRef.current = typeof next === "function" ? next(ovFilterRef.current) : next;
    paintFilter(ovFilterRef.current);
  };
  const [ovToggle, setOvToggle] = useState(false);
  return { cursorKey, setCursorKey, lastCursor, sidebarTopLine, setSidebarTopLine, ovCursor, setOvCursor, ovFilter, paintFilter, ovFilterRef, setOvFilter, ovToggle, setOvToggle };
}

type M2 = M1 & ReturnType<typeof useOverlayState>;

/** The composer's draft and the state of a question being answered. */
function useComposerState(m: M2) {
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  // Where the last pasted chunk left the draft, and when. A terminal can write
  // one drop in two goes, and `pasteText` joins the halves back up while the
  // seam is open — see `readSplitDrop`.
  //
  // `chip` is the other half of that, and it is there only when the chunk went
  // aside as a `[pasted n lines]` chip: the draft before it, and the raw text
  // it holds. A block cut in two is then pasted again whole, from `from`, so
  // the reader gets one chip holding every line instead of two holding some
  // each. Only a chunk that was itself a chip joins, because a chunk that was
  // not is the reader's own writing — prose joined onto the next paste would
  // disappear into its chip.
  const pasteSeam = useRef<PasteSeam | null>(null);
  // The files on their way to a daemon right now, by the path they are read
  // from. A drop over the inline cap leaves no chip until its bytes land, so
  // in that window there is nothing for `revealDrop` to match and a second
  // paste of the path reads as a fresh drop — which at this size means the
  // whole file over the link twice, and a `clip-2.mp4` nobody asked for.
  // A ref and not state: nothing paints from it, and a chunk is judged against
  // what is in flight now rather than at the last render.
  const uploading = useRef(new Set<string>());
  // Answering a question uses its own buffer and cursor so the composer draft
  // is preserved across the interruption.
  const [answerDraft, setAnswerDraft] = useState("");
  const [questionCursor, setQuestionCursor] = useState(0);
  // An AskUserQuestion call carries up to four questions, stepped through one
  // at a time. The answers collect here and go to the daemon in one command.
  const [answersGiven, setAnswersGiven] = useState<string[]>([]);
  // The prefix menu: which row is under the cursor, and whether esc has shut
  // it for the name being typed.
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuClosed, setMenuClosed] = useState(false);
  const [quitArmed, setQuitArmed] = useState(false);
  const quitTimer = useRef<NodeJS.Timeout | null>(null);
  /** When esc last interrupted a turn, and when it last armed the rewind chord. */
  const interruptedAt = useRef(0);
  const armedAt = useRef(0);
  /**
   * The walk back through the messages this thread has sent. Null whenever the
   * draft is the person's own text — see `history.ts`.
   */
  const [walk, setWalk] = useState<HistoryWalk | null>(null);
  return { draft, setDraft, caret, setCaret, pasteSeam, uploading, answerDraft, setAnswerDraft, questionCursor, setQuestionCursor, answersGiven, setAnswersGiven, menuIndex, setMenuIndex, menuClosed, setMenuClosed, quitArmed, setQuitArmed, quitTimer, interruptedAt, armedAt, walk, setWalk };
}

type M3 = M2 & ReturnType<typeof useComposerState>;

/** What the mouse left behind: the last press, and a drag that scrolls. */
function usePointerState(m: M3) {
  /** Transcript line the mouse went down on, so a click can fold what it hit. */
  const pressedLine = useRef<number | null>(null);
  /** The last press, so the next one can tell a double click from a click. */
  const clickRun = useRef<ClickRun | null>(null);
  /**
   * The repeating scroll of a selection drag held past a pane's edge, with the
   * direction it runs in: -1 towards the older lines, +1 towards the newest.
   * Clearing it on release is not tidying — a timer left running scrolls the
   * transcript for ever.
   */
  const dragScroll = useRef<{ dir: number; timer: ReturnType<typeof setInterval> } | null>(null);
  /** The latest step, so the timer never calls a stale render's closure. */
  const dragStep = useRef<(dir: number) => void>(() => {});
  return { pressedLine, clickRun, dragScroll, dragStep };
}

type M4 = M3 & ReturnType<typeof usePointerState>;

/** The sidebar's rows and window, and the width left for the main pane. */
function useFrame(m: M4) {
  const { cursorKey, lastCursor, sidebarTopLine, size, state } = m;
  // The covey title row goes first, and only here: `sidebarRows` is the tree,
  // and the title row is the header above it (#247).
  const rows = useMemo(() => [chatRow(state), ...sidebarRows(state)], [state]);
  const cursor = cursorIndex(rows, cursorKey, lastCursor.current);
  const sidebarVisible = !state.sidebarCollapsed && size.cols >= 70;
  // Hoisted out of Sidebar for the same reason the transcript's lines are:
  // the click hit test and the painter have to agree on which row is where.
  // The panels of the sidebar's place sit between the title row and the list
  // (#249), so the list's window is that much shorter and the hit test starts
  // that much lower. They are one number, read here and in `pointer.ts`.
  // Not memoised: a machine's panels change inside the `MachineState` the map
  // already holds, so the map's identity says nothing about them, and a memo
  // keyed on it painted the first answer for ever (found in a live run). It is
  // a few boxes, so it costs less than the stale paint would.
  const panel = sidebarVisible ? panelsFor(state.machines, state.order, "sidebar", size.rows) : [];
  const sidebarH = Math.max(0, size.rows - 2 - panel.length);
  const allCells = useMemo(() => sidebarCells(rows), [rows]);
  // Clamped here and nowhere else: the list shrinks under a window the reader
  // left at the bottom — a project folds, a thread is archived — and a window
  // past the end would paint nothing at all.
  const cellTop = sidebarTop(allCells, cursor, sidebarH, sidebarTopLine, false);
  const cells = useMemo(() => sidebarWindow(allCells, cellTop, sidebarH), [allCells, cellTop, sidebarH]);
  const mainW = size.cols - (sidebarVisible ? SIDEBAR_W : 0);
  return { rows, cursor, sidebarVisible, sidebarH, allCells, cellTop, cells, mainW, panel };
}

type M5 = M4 & ReturnType<typeof useFrame>;

/** The composer's prefix menu, and the rows it and the composer take. */
function useComposerMenu(m: M5) {
  const { answerDraft, answersGiven, caret, draft, mainW, menuClosed, menuIndex, questionCursor, size, state, store } = m;
  const pending = store.pendingRequest();
  // Wrap here rather than in Composer: the box has to be sized to the wrapped
  // row count, so both need the same answer.
  const editorRows = useMemo(() => Ed.wrapEditorLines(draft, mainW - 4), [draft, mainW]);
  const maxEditorRows = 10;
  // A prefix menu is a property of the draft, not a mode: it is open whenever
  // the draft is part way through a command name or a file mention, and esc
  // has not shut it. `/` wins, because a draft cannot be both.
  // Not while the diff panel or the shell is up: either takes the keys, so a
  // draft left over from before must not hold a menu open or take tab off the
  // focus.
  const composerActive = state.focus === "composer" && !state.overlay && !state.diffView && !state.terminal?.open && !pending && !!state.view;
  const token = composerActive ? commandToken(draft) : null;
  const mention = composerActive && token === null ? mentionAt(draft, caret) : null;
  // The directory being completed. The daemon reads it once; the leaf filters
  // it here, so a word costs one request rather than one per keystroke.
  const mentionDirPath = mention ? mentionDir(mention.text) : null;
  const listing = mentionDirPath !== null ? state.view?.dirs.get(mentionDirPath) : undefined;
  const commandItems = useMemo(
    () => (token === null ? [] : commandMenu(state.view?.commands ?? null, LOCAL_COMMANDS, token)),
    [token, state.view?.commands],
  );
  const mentionItems = useMemo(
    () => (mention === null ? [] : filterEntries(listing?.entries ?? [], mentionLeaf(mention.text))),
    [mention?.text, listing],
  );
  const menuKind = menuClosed ? null : token !== null ? "command" : mention !== null ? "mention" : null;
  const menuItems: unknown[] = menuKind === "command" ? commandItems : menuKind === "mention" ? mentionItems : [];
  const menu: MenuView | null = menuKind === null ? null : {
    rows: menuKind === "command" ? commandRows(commandItems) : entryRows(mentionItems),
    index: Math.min(menuIndex, Math.max(0, menuItems.length - 1)),
    empty: menuKind === "command"
      ? (state.view?.commands == null ? "the commands arrive when this thread starts its first turn" : "no command matches")
      : listing?.loading ? "reading the directory…" : listing?.error ? listing.error : "no file matches",
  };
  const composerRows = (pending
    ? 3 + (pending.kind === "question" && answerDraft.length > 0 ? 1 : 0)
    : Math.min(maxEditorRows, Math.max(1, editorRows.length)) + 2)
    + (menu ? menuHeight(menu) : 0);
  const transcriptH = Math.max(3, size.rows - composerRows - 2 - 1);
  const questionUi = useMemo(() => ({ cursor: questionCursor, answered: answersGiven }), [questionCursor, answersGiven]);
  return { pending, editorRows, maxEditorRows, composerActive, token, mention, mentionDirPath, listing, commandItems, mentionItems, menuKind, menuItems, menu, composerRows, transcriptH, questionUi };
}

type M6 = M5 & ReturnType<typeof useComposerMenu>;

/** The transcript's lines, and the pictures among them. */
function useTranscriptLayout(m: M6) {
  const { mainW, questionUi, state } = m;
  // A path in the transcript belongs to the daemon's host, and the file
  // manager belongs to this one. So paths are only openable when the thread's
  // machine is the loopback one; a URL is openable from any machine.
  const viewMachine = state.view?.machine ?? null;
  const viewHome = viewMachine ? (state.machines.get(viewMachine)?.info?.homeDir ?? undefined) : undefined;
  const viewProjectId = state.view?.thread?.projectId ?? null;
  // Where the thread's own daemon answers over HTTP, so a file covey is
  // showing opens in a browser (#160). The same host, port and token the
  // client already dials, because the daemon serves both on one listener.
  const viewFileBase = viewMachine ? httpBaseFor(viewMachine, state.machines.get(viewMachine)?.saved.token) : undefined;
  // The reference forms of the extensions that reach this thread (#277).
  const viewExtensions = viewMachine ? state.machines.get(viewMachine)?.info?.extensions : undefined;
  const viewFleet = viewMachine ? fleetOf(state.machines.get(viewMachine)?.info?.settings?.fleet, state.machines.get(viewMachine)?.saved.fleet) : "";
  const viewProject = viewMachine && viewProjectId ? state.machines.get(viewMachine)?.projects.get(viewProjectId) : undefined;
  const viewPool = viewProject ? projectPool(viewProject) : null;
  // A `#N` and a `!N` link to the addresses the project's forge gives (#282),
  // and the reference forms of the extensions that reach this thread (#277).
  const viewLinks = JSON.stringify(viewProject?.links ?? {});
  const viewReferences = useMemo(() => [...forgeForms(JSON.parse(viewLinks) as ForgeLinks), ...referenceForms(viewExtensions, { fleet: viewFleet, pool: viewPool })], [viewLinks, viewExtensions, viewFleet, viewPool]);
  const viewActions = useMemo(() => liveActions(viewExtensions, { fleet: viewFleet, pool: viewPool }), [viewExtensions, viewFleet, viewPool]);
  const linkCtx = useMemo<LinkContext>(() => ({ localFiles: !!viewMachine && isLoopbackUrl(viewMachine), homeDir: viewHome, fileBase: viewFileBase, references: viewReferences, actions: viewActions.size ? viewActions : undefined }), [viewMachine, viewHome, viewFileBase, viewReferences, viewActions]);
  // The lines of every item that did not change. A streamed reply replaces one
  // item and leaves the rest alone, so without this the client lays out the
  // whole transcript sixteen times a second to follow a single paragraph.
  // Lazily: `useRef`'s argument is evaluated on every render and all but the
  // first are thrown away, which in a file about per-render cost would be a Map
  // and a wrapper allocated thousands of times a session for no effect.
  const itemLines = useRef<ItemLines>(undefined);
  itemLines.current ??= new ItemLines();
  // The palette is not state and not a prop — it is one object every renderer
  // reads — so the memos that hold painted lines have to be told when it
  // changes, or a new theme paints the frame around a transcript still in the
  // old colours. `themeGeneration` is the number that says it did.
  const themeGen = themeGeneration();
  // The outbox changes in place and gives a new list for a thread when its
  // messages change, so the list is the memo's key.
  const locals = state.view ? state.outbox.of(state.view.machine, state.view.threadId) : NO_LOCALS;
  const baseLayout = useMemo(() => layoutTranscript(state.view, mainW - 2, state.toggledRows, questionUi, state.lod, linkCtx, itemLines.current, locals), [state.view, mainW, state.toggledRows, questionUi, state.lod, linkCtx, themeGen, locals]);
  // Append the live activity row outside the heavy memo, so the spinner can
  // animate without re-rendering every timeline item.
  const layout = useMemo(() => {
    const turn = state.view?.thread?.latestTurn;
    if (!turn || turn.state !== "running") return baseLayout;
    const items = [...(state.view?.items.values() ?? [])];
    const tools = items.filter((i) => i.kind === "tool" && i.turnId === turn.turnId);
    const active = tools.find((i) => i.kind === "tool" && i.status === "running");
    return {
      ...baseLayout,
      lines: [...baseLayout.lines, activityLine({
        tick: state.tick,
        elapsedMs: Date.now() - Date.parse(turn.startedAt),
        tools: tools.length,
        toolActive: !!active,
        unprompted: turn.unprompted,
      })],
    };
  }, [baseLayout, state.view, state.tick]);
  // Hoisted out of DiffPanel so mouse hit-testing and rendering agree on the
  // same line array.
  /**
   * Every row `covey show` drew, in transcript order, with the line it is on.
   *
   * The line is kept beside the file so a click can say *which* of them it hit:
   * the agent may show one file twice, and a search by path would then open the
   * first of the two whichever the reader pointed at.
   */
  const mediaRows = useMemo(() => [...layout.media.entries()].sort((a, b) => a[0] - b[0]), [layout.media]);
  /** The same list, as the preview walks it with the arrow keys (#165). */
  const mediaRefs = useMemo<MediaRef[]>(() => mediaRows.map(([, ref]) => ref), [mediaRows]);
  return { viewMachine, viewHome, viewProjectId, viewFileBase, linkCtx, itemLines, themeGen, baseLayout, layout, mediaRows, mediaRefs };
}

type M7 = M6 & ReturnType<typeof useTranscriptLayout>;

/** The diff's and the shell's lines, and the scroll over the transcript. */
function useScroll(m: M7) {
  const { layout, mainW, state, store, themeGen, transcriptH } = m;
  const diffLines = useMemo(() => (state.diffView?.diff ? diffToLines(state.diffView.diff.patch, mainW - 2) : []), [state.diffView?.diff, mainW, themeGen]);
  /**
   * The shell's rows, hoisted out of `TerminalPanel` for the same reason the
   * diff's are: the mouse hit test and the renderer have to agree on one array.
   *
   * Keyed on `logGen` and not on the log itself. The log is mutated in place —
   * a build writes hundreds of chunks and a copy per chunk is a copy too many —
   * so its identity never changes and nothing but the generation says it moved.
   * The theme is in the key as well, because a palette that moves leaves every
   * memoised row painted in the colours the process started in.
   */
  const terminalLines = useMemo(() => state.terminal?.log.rows() ?? [], [state.terminal?.log, state.terminal?.logGen, themeGen]);
  /** The `!` command's screen, read once per change of it rather than once per paint. */
  const runLines = useMemo(() => state.run?.screen.lines() ?? [], [state.run?.screen, state.run?.gen, themeGen]);
  // The scroll the screen shows. The store's count is measured from the bottom
  // and the transcript grows there while a reply streams, so a paint resolves
  // the reader's anchor against the layout it draws (`scroll.ts`). The
  // handlers below measure from `liveScroll`, never from the store's count.
  const scrollFromBottom = useMemo(() => resolveScroll(layout, state.scrollFromBottom, state.scrollAnchor, transcriptH), [layout, state.scrollFromBottom, state.scrollAnchor, transcriptH]);
  /** The reader's place against the layout on screen, read from the live store. */
  const liveScroll = (live: AppState) => resolveScroll(layout, live.scrollFromBottom, live.scrollAnchor, transcriptH);
  /** Scroll to `n` lines from the bottom, and anchor on the line that lands under the top row. */
  const scrollTo = (n: number) => store.setScroll(n, anchorAt(layout, n, transcriptH));
  const machineName = state.view ? (state.machines.get(state.view.machine)?.info?.name ?? "") : "";
  return { diffLines, terminalLines, runLines, scrollFromBottom, liveScroll, scrollTo, machineName };
}

type M8 = M7 & ReturnType<typeof useScroll>;

/** Keep the sidebar cursor on a row that exists, and its window on the cursor. */
function useCursorEffects(m: M8) {
  const { allCells, cursor, cursorKey, lastCursor, rows, setCursorKey, setSidebarTopLine, sidebarH } = m;
  useEffect(() => { lastCursor.current = cursor; }, [cursor]);
  /**
   * The cursor pulls the window to itself, and only when the cursor moves.
   *
   * `cursorKey` is the dependency and the index is not, on purpose. The index
   * changes whenever the tree re-sorts — a turn on any machine moves a thread
   * to the top of its project — and a window that followed that would drag the
   * screen back to the cursor while the reader was reading somewhere else,
   * which is #114 in the other pane. The reader's own scroll is clamped at
   * paint time instead.
   *
   * The window usually needs no move, because the row is already on screen:
   * `sidebarTop` then returns the number it was given and React paints
   * nothing. That is what makes a click cost no scroll.
   */
  useEffect(() => {
    setSidebarTopLine((top) => sidebarTop(allCells, cursor, sidebarH, top, true));
  }, [cursorKey, sidebarH]);
  // The key has to name a row that exists. When the row it named has gone,
  // `cursorIndex` has already fallen back to the nearest surviving one; write
  // that row's key back, or the cursor is an index again until the next move.
  //
  // An empty key names no row, so it is never written back: it falls to row
  // 0, which is the first project as soon as there is one. And a key from
  // above the machines section is not written onto that section: at start,
  // and whenever the projects go with their machine, the section is all
  // there is, and a cursor seated there would sit below the projects once
  // they came back. It goes back to empty instead, and falls to row 0.
  useEffect(() => {
    if (cursorKey === "" || rows.length === 0 || rows.some((r) => r.key === cursorKey)) return;
    const to = rows[cursor]!;
    if (isMachinesRowKey(to.key) && !isMachinesRowKey(cursorKey)) { setCursorKey(""); return; }
    setCursorKey(to.key);
  }, [rows, cursorKey, cursor]);
  return {  };
}

type M9 = M8 & ReturnType<typeof useCursorEffects>;

/** Keep the answer, the drafts and the menu in step with what is open. */
function useDraftEffects(m: M9) {
  const { draft, exit, mention, mentionDirPath, pending, setAnswerDraft, setAnswersGiven, setCaret, setDraft, setMenuClosed, setMenuIndex, setQuestionCursor, setWalk, state, store, token } = m;
  // Reset the answer buffer when a different request comes up, so a stale
  // half-typed answer never carries into the next question.
  const pendingId = pending && (pending.kind === "approval" || pending.kind === "question") ? pending.requestId : null;
  useEffect(() => { setAnswerDraft(""); setQuestionCursor(0); setAnswersGiven([]); }, [pendingId]);
  // A relaunch is the CLI's job (it rebuilds and re-execs); all we do is
  // unmount cleanly so the terminal is handed back in one piece.
  useEffect(() => { if (state.relaunch) { store.shutdown(); exit(); } }, [state.relaunch, store, exit]);
  // per-thread drafts
  const threadKey = state.selected?.threadId ?? "";
  // A walk belongs to the thread it started in, thus a different thread ends it.
  useEffect(() => { setDraft(store.draft(threadKey)); setCaret(store.draft(threadKey).length); setWalk(null); }, [threadKey, store]);
  useEffect(() => { store.setDraft(threadKey, draft); }, [draft, threadKey, store]);
  // A different name is a different question, so the cursor goes back to the
  // top and a menu the reader shut comes back.
  const menuKey = token !== null ? `/${token}` : mention ? `@${mention.text}` : null;
  useEffect(() => { setMenuIndex(0); setMenuClosed(false); }, [menuKey]);
  // The daemon holds the files, so the directory behind an `@` has to be
  // fetched. `loadDir` reads each one once.
  useEffect(() => { if (mentionDirPath !== null) void store.loadDir(mentionDirPath); }, [mentionDirPath, threadKey, store]);
  return { pendingId, threadKey, menuKey };
}

type M10 = M9 & ReturnType<typeof useDraftEffects>;

/** The overlay openers, the cursor moves, and what the current row acts on. */
function useRowContext(m: M10) {
  const { cursor, lastCursor, rows, setCursorKey, setOvCursor, setOvFilter, setOvToggle, sidebarVisible, state, store, transcriptH } = m;
  const openPick = (title: string, options: PickOption[], onPick: (id: string, checked: boolean) => void, toggle?: string, onCancel?: () => void, many?: { marked: Set<string>; onMany: (ids: string[]) => void }) => { setOvCursor(0); setOvFilter(""); setOvToggle(false); store.setOverlay({ kind: "pick", title, options, onPick, toggle, onCancel, many }); };
  /** A pick of many: space marks, enter hands over the marked ids. */
  const openPickMany = (title: string, options: PickOption[], marked: string[], onMany: (ids: string[]) => void) => openPick(title, options, () => {}, undefined, undefined, { marked: new Set(marked), onMany });
  const openInput = (title: string, onSubmit: (v: string) => void, initial = "", placeholder?: string, onCancel?: () => void) => { setOvFilter(initial); store.setOverlay({ kind: "input", title, onSubmit, initial, placeholder, onCancel }); };
  /** The same prompt with the characters hidden: a secret's value (#126). */
  const openSecretInput = (title: string, onSubmit: (v: string) => void, placeholder?: string, onCancel?: () => void) => { setOvFilter(""); store.setOverlay({ kind: "input", title, onSubmit, mask: true, placeholder, onCancel }); };

  // ---- actions ----------------------------------------------------------------
  const currentRow = rows[cursor];

  /**
   * Move the cursor `delta` rows and remember the row it lands on. The update
   * is functional because Ink hands a batched chunk of j/k — or of wheel
   * events — to one handler call: reading `cursor` from the closure would make
   * the whole chunk one step.
   */
  const moveCursor = (delta: number) => setCursorKey((k) => {
    const to = rows[Math.max(0, Math.min(rows.length - 1, cursorIndex(rows, k, lastCursor.current) + delta))];
    return to ? to.key : k;
  });
  /** Put the cursor on a row the mouse found, by index. */
  const pointCursor = (index: number) => { const r = rows[index]; if (r) setCursorKey(r.key); };
  // The machine and project an action on the current row acts on. A project
  // row stands for a pool, and the row's own `machine` is the pool's first
  // member in sidebar order, which may be offline; the action goes to a
  // connected member instead. A run started here, the issues it reads, and
  // the machine panel all follow this. `||`, not `??`: the machines header
  // names no machine, and its empty string must fall through.
  const rowContext = (row?: SidebarRow): { machine?: string; projectId?: string } => {
    if (row?.kind === "project" && row.pool) {
      const live = row.pool.find((x) => state.machines.get(x.machine)?.conn === "connected") ?? row.pool[0]!;
      return { machine: live.machine, projectId: live.projectId };
    }
    return { machine: row?.machine || undefined, projectId: row?.projectId };
  };
  const rowCtx = rowContext(currentRow);
  const contextMachine = state.selected?.machine || rowCtx.machine || state.order[0];
  // A project chat stands in a hidden project, so an act there is for the project it is about.
  const openProject = state.view?.thread?.projectId;
  const contextProject = (openProject && state.machines.get(state.view!.machine)?.projects.get(openProject)?.chatOf) || openProject || rowCtx.projectId;
  /**
   * The project an act on a project works in: the one under the cursor when
   * the cursor is on one, because that is the project the summary beside it
   * names; else the open thread's.
   *
   * Adding a machine to a pool and the environment panel both read it, so a
   * reader who moved the cursor and one who opened a thread get the project
   * they are looking at either way.
   */
  const projectCtx = (): { machine?: string; projectId?: string } =>
    currentRow?.kind === "project" ? rowCtx : { machine: contextMachine, projectId: contextProject };

  /**
   * Moving the sidebar cursor shows what it is pointing at: a thread opens in
   * the transcript, a project or machine draws its summary (below). Only the
   * thread costs anything, so it is debounced — holding ↓ through a long list
   * should not fetch a snapshot per row. Focus stays where it is: this is
   * browsing, not opening.
   */
  // The covey title row previews the chat as a thread row does, once a
  // machine holds one; before that there is nothing to show.
  const hovers = currentRow?.kind === "thread" || (currentRow?.kind === "chat" && !!currentRow.thread);
  const hoverMachine = hovers ? currentRow!.machine : null;
  const hoverThread = hovers ? currentRow!.thread!.id : null;
  const openMachine = state.selected?.machine ?? null;
  const openThread = state.selected?.threadId ?? null;
  useEffect(() => {
    if (!sidebarVisible || state.focus !== "sidebar" || !hoverMachine || !hoverThread) return;
    if (hoverMachine === openMachine && hoverThread === openThread) return;
    // A screen's worth, not the whole conversation: a preview can only paint
    // `transcriptH` lines, and the items it cannot paint still cost a fetch and
    // a full re-layout on every frame. The rest arrives if the reader stays.
    const t = setTimeout(() => void store.select({ machine: hoverMachine, threadId: hoverThread }, previewPage(transcriptH)), PREVIEW_MS);
    return () => clearTimeout(t);
  }, [sidebarVisible, state.focus, hoverMachine, hoverThread, openMachine, openThread, transcriptH, store]);
  return { openPick, openPickMany, openInput, openSecretInput, currentRow, moveCursor, pointCursor, rowContext, rowCtx, contextMachine, contextProject, projectCtx, hoverMachine, hoverThread, openMachine, openThread };
}

type M11 = M10 & ReturnType<typeof useRowContext>;

/** Which pane holds the main area, and what follows from it. */
function usePane(m: M11) {
  const { currentRow, layout, mainW, sidebarVisible, state, stdout, store, transcriptH } = m;
  /**
   * The main pane stands in for the conversation while the cursor is on a
   * project or a machine. The archived folder is a container, not a place, so
   * it keeps showing whatever conversation is open.
   */
  const summaryRow = sidebarVisible && state.focus === "sidebar" && currentRow && (currentRow.kind === "project" || currentRow.kind === "machine" || currentRow.kind === "machines" || currentRow.kind === "fleet" || currentRow.kind === "empty") ? currentRow : null;

  /**
   * That page is sized in items but the pane is measured in lines, so a thread
   * of one-line items can come up short. Nobody should see a half-empty
   * transcript because of how we paged it: ask for another page until it covers
   * the pane, or there is nothing older left. Only while the transcript is the
   * pane on screen — filling one nobody is looking at is the work we just went
   * to the trouble of not doing.
   */
  /**
   * Which pane holds the place the transcript lives (#10).
   *
   * One answer for the painter, the keys, the scroll and the mouse — see
   * `paneOf`. Everything below reads this and never its own `?:` chain over
   * the same three fields.
   */
  const pane: Pane = paneOf(state, !!summaryRow);
  /** The shell is that pane. Named, because a dozen places ask. */
  const termOpen = pane === "terminal";
  const transcriptOnScreen = pane === "transcript";
  const shortOfScreen = transcriptOnScreen && !!state.view && !state.view.loading && !state.view.loadingOlder && state.view.hasMore && layout.lines.length < transcriptH;
  useEffect(() => { if (shortOfScreen) void store.loadOlder(previewPage(transcriptH)); }, [shortOfScreen, transcriptH, store]);

  /**
   * Tell the shell how big its pane is, so a command it runs gets `COLUMNS`
   * and `LINES` that match what the reader sees.
   *
   * Only when the panel is open: a shell nobody is looking at has no size, and
   * a round trip per resize of a hidden pane is a round trip for nothing. With
   * no pty this reaches the next command and not the one running, which is all
   * a resize can mean through a pipe.
   */
  useEffect(() => {
    if (!termOpen) return;
    void store.resizeTerminal(Math.max(20, mainW - 2), Math.max(1, transcriptH - 2));
  }, [termOpen, mainW, transcriptH, store]);
  /**
   * A `!` command's screen follows the pane it would take. The size it
   * starts at goes with the command (`sendCommand`); this follows a resize
   * while it runs, which the program reads as its window resized.
   */
  useEffect(() => {
    if (!state.run) return;
    const size = runPaneSize(mainW, transcriptH);
    store.setRunSize(size.cols, size.rows);
  }, [state.run?.terminalId, mainW, transcriptH, store]);

  // ---- runs -----------------------------------------------------------------

  /** The run the panel is showing. Read fresh: a member changes under it. */
  const overlayRun = state.overlay?.kind === "run" ? store.run(state.overlay.machine, state.overlay.runId) : null;

  // ---- mouse ----------------------------------------------------------------
  // Screen geometry, 1-based to match the terminal's own coordinates. Row 1 is
  // the header, row 2 the divider, then the transcript box.
  const TRANSCRIPT_TOP = 3;
  const mainX0 = sidebarVisible ? SIDEBAR_W : 0;

  /**
   * Forget a picture in the terminal once the overlay holding it has gone.
   *
   * Keyed on the id, so this covers every way it can go: esc, another picture
   * opened over it, and the client shutting down. Without it every preview a
   * reader opened would stay in the terminal's memory for the whole session.
   */
  const shownImage = state.overlay?.kind === "media" && state.overlay.view.kind === "ready" ? state.overlay.view.id : null;
  useEffect(() => {
    if (shownImage == null) return;
    return () => { stdout.write(kittyDelete(shownImage)); };
  }, [shownImage, stdout]);
  return { summaryRow, pane, termOpen, transcriptOnScreen, shortOfScreen, overlayRun, TRANSCRIPT_TOP, mainX0, shownImage };
}

type M12 = M11 & ReturnType<typeof usePane>;

/**
 * Everything the screen reads, built a step at a time. Each step is a hook
 * that reads what the steps before it made, in the order the hooks ran when
 * they were all one function, so every effect still runs in the same order.
 */
export function useAppModel(store: Store) {
  const m1: M1 = { store, ...useScreen(store) };
  const m2: M2 = { ...m1, ...useOverlayState(m1) };
  const m3: M3 = { ...m2, ...useComposerState(m2) };
  const m4: M4 = { ...m3, ...usePointerState(m3) };
  const m5: M5 = { ...m4, ...useFrame(m4) };
  const m6: M6 = { ...m5, ...useComposerMenu(m5) };
  const m7: M7 = { ...m6, ...useTranscriptLayout(m6) };
  const m8: M8 = { ...m7, ...useScroll(m7) };
  const m9: M9 = { ...m8, ...useCursorEffects(m8) };
  const m10: M10 = { ...m9, ...useDraftEffects(m9) };
  const m11: M11 = { ...m10, ...useRowContext(m10) };
  const m12: M12 = { ...m11, ...usePane(m11) };
  useSetupPick(m12);
  return m12;
}

/** The store read a setup checklist (#252): offer it as a pick, once. */
function useSetupPick(app: M12) {
  const setup = app.state.setup;
  useEffect(() => {
    if (!setup) return;
    app.store.clearSetup();
    openSetupPick(app, setup.machine, setup.rows);
  }, [setup]);
}

/**
 * A key as a handler sees it: ink's, and `pasted` when more of the chunk it
 * came in follows it (#128).
 */
export type AppKey = Key & { pasted?: boolean };

/** Everything App's handlers read: the state, the layout, and the setters. */
export type AppCtx = ReturnType<typeof useAppModel>;
