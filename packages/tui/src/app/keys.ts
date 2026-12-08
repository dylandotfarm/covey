import type { UserMessageItem } from "@covey/protocol";
import { type Key } from "ink";
import { appendFileSync } from "node:fs";
import { takeWindowReports } from "../media.js";
import { parseMouse } from "../mouse.js";
import * as Ed from "../editor.js";
import { PERMISSION_CYCLE } from "./shared.js";
import { rewindAction } from "../rewind.js";
import type { AppCtx, AppKey } from "./model.js";
import { expandLastTool, handleMouse, scrollPane, stopDragScroll } from "./pointer.js";
import { pasteText } from "./paste.js";
import { handleOverlayKey } from "./overlayKeys.js";
import { palette } from "./palette.js";
import { newThread } from "./projects.js";
import { acceptMenu, handleComposerKey } from "./composer.js";
import { handleSidebarKey } from "./sidebarKeys.js";
import { keyBytes } from "../termScreen.js";
import { cutTo } from "../width.js";

export function onInput(app: AppCtx, rawInput: string, rawKey: Key) {
  const { cellSize, pending, state, store, termOpen } = app;
  // The kitty protocol reports press *and* release for every key; acting on
  // both would double each keystroke. Repeats are real input, so keep them.
  if (rawKey.eventType === "release") return;
  if (process.env.COVEY_KEYLOG) { try { appendFileSync(process.env.COVEY_KEYLOG, JSON.stringify({ input: rawInput, key: rawKey, focus: state.focus }) + "\n"); } catch { /* ignore */ } }
  // The terminal's answers about its window arrive the same way, and have to
  // go the same way: an escape left in the stream is typing to `useInput`.
  // A resize is what raises them — covey's own question about the cell size,
  // and the size reports some terminals send unasked — so the reader who
  // dragged the window found them in the composer.
  const reports = takeWindowReports(rawInput);
  if (reports.cell) cellSize.current = reports.cell;
  const input = reports.rest;
  // Nothing of the chunk but the terminal's own words, so there is nothing
  // left to do with it. What is left over is a paste that carried a report,
  // which goes on as the reader's. A chunk that was empty to begin with is a
  // key ink named instead, an arrow or a page, and it goes on too.
  if (input === "" && rawInput !== "") return;
  // Mouse reports arrive through the same channel as keys; Ink leaves them
  // intact as an unrecognised CSI, so pick them off before anything can treat
  // them as typed text.
  const mouseEvents = parseMouse(input);
  if (mouseEvents.length > 0) {
    // A program on the `!` screen gets no mouse: covey asked the terminal for
    // the reports, not the program, and a click would arrive as typing.
    if (app.pane !== "run") for (const m of mouseEvents) handleMouse(app, m);
    return;
  }
  if (app.pane === "run") { handleRunKey(app, input, rawKey); return; }
  // Any real keystroke dismisses a selection, and with it any drag still
  // scrolling past an edge.
  if (state.selection) { stopDragScroll(app); store.clearSelection(); }
  // Ink batches rapid keystrokes (and pastes) into one string. In the
  // composer a multi-char chunk is a paste; elsewhere replay it key by key.
  const special = rawKey.upArrow || rawKey.downArrow || rawKey.leftArrow || rawKey.rightArrow || rawKey.return || rawKey.escape || rawKey.tab || rawKey.backspace || rawKey.delete || rawKey.pageUp || rawKey.pageDown || rawKey.ctrl || rawKey.meta || rawKey.super;
  // `editing` is the composer taking text. The shell takes text too, and
  // not through the composer's rules: a paste there is a chip (#128) and a
  // paste at a shell prompt is the command.
  //
  // The focus is read from the store and not from this render: a paste in
  // the sidebar moves it, and a terminal can write one dropped path in two
  // reads (#130). The second half can arrive before React paints the move,
  // and a tail read against the old focus is sidebar keys again.
  const focus = store.getState().focus;
  const editing = focus === "composer" && !state.overlay && !termOpen && !pending;
  // A chunk the shell is to have goes in whole. Replayed key by key it would
  // paint once per character, which for a pasted command line is the whole
  // frame budget spent on a paste the reader cannot read mid-flight anyway.
  // `input` and never `rawInput`: the terminal's own window reports have
  // already been taken out of it, and one left in would be run as a command.
  if (termOpen && input.length > 1 && !special) { handleTerminalKey(app, input, rawKey); return; }
  // A paste where a bare letter is a command is never replayed as keys: a
  // dropped path held an `n` and an `x`, and the sidebar made a thread and
  // archived one. In the sidebar the paste goes to the composer, which is
  // where the reader meant the file to go. Where no text goes, it goes
  // nowhere, and an approval is one of those places — a `y` in a path would
  // allow the tool call.
  if (input.length > 1 && !special && !editing && Ed.isPasteChunk(input) && !takesText(app)) { routePasteChunk(app, input, focus); return; }
  if (input.length > 1 && !special && !(editing && !/^[\r\n]+$/.test(input))) { replayChunk(app, input, rawKey); return; }
  if (editing && input.length > 1 && !special) {
    pasteText(app, input);
    return;
  }
  handleKey(app, input, rawKey);
}

/**
 * A paste chunk outside a field that takes text. In the sidebar with a
 * thread open, it goes to the composer. Everywhere else, covey drops it and
 * tells the reader why.
 */
function routePasteChunk(app: AppCtx, input: string, focus: string) {
  const { pending, state, store } = app;
  if (focus === "sidebar" && !state.overlay && !pending && state.view) {
    store.setFocus("composer");
    pasteText(app, input);
  } else {
    const why = state.overlay ? "this panel takes no text" : pending ? "answer the request first" : "open a thread first";
    store.notify(`covey did not use the paste: ${why}`, "warning");
  }
}

/** Replay a chunk of several characters to `handleKey`, one key at a time. */
function replayChunk(app: AppCtx, input: string, rawKey: Key) {
  // `pasted` marks a key with more of its chunk behind it. The last
  // character of a chunk is never marked: whatever ends a chunk is the
  // last thing the reader did, whether they pasted it or typed it, and a
  // rule that dropped it would eat the enter of a fast typist. Only the
  // one-line prompts read this (#128).
  const chars = [...input];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const k = { ...rawKey, pasted: i < chars.length - 1 };
    if (ch === "\r" || ch === "\n") handleKey(app, "", { ...k, return: true });
    else if (ch === "\t") handleKey(app, "", { ...k, tab: true });
    else if (ch === "\x1b") handleKey(app, "", { ...k, escape: true });
    else handleKey(app, ch, k);
  }
}

/**
 * Whether the keys go to a field that takes text, where a paste is text and
 * replays as text: a prompt, a pick's filter, the palette, or the answer to
 * a question.
 */
export function takesText(app: AppCtx): boolean {
  const { pending, state, store } = app;
  const ov = state.overlay;
  if (ov) return ov.kind === "input" || ov.kind === "pick" || ov.kind === "palette";
  return store.getState().focus === "composer" && pending?.kind === "question";
}

export function handleKey(app: AppCtx, input: string, key: AppKey) {
  const { menu, pane, sidebarVisible, state, store, termOpen, transcriptH } = app;
  // quit
  if (handleQuitKey(app, input, key)) return;
  // overlays capture everything
  if (state.overlay) { handleOverlayKey(app, input, key); return; }
  /* ctrl+` opens the thread's shell, and does it from anywhere — the
     composer included, like every other pane key.

     It arrives as ``input === "`"`` with `ctrl` on both routes, which is
     luck worth writing down. Under the kitty protocol it is codepoint 96
     with the ctrl modifier. Without it the terminal sends a bare NUL, and
     Ink's legacy parser turns a control byte into `String.fromCharCode(b +
     96)` — which for 0 is the backtick itself. So this needs no ctrl
     fallback of its own, unlike the cmd bindings below. The one cost is
     that a terminal with no kitty protocol sends the same NUL for
     ctrl+space, so there it opens the shell too. */
  // A `!` command still running here takes the key first: ctrl+` brings its
  // screen back, which is where the reader left it.
  if (key.ctrl && input === "`") { if (!store.toggleRun()) void store.toggleTerminal(); return; }
  // The shell is a place to type, so it takes the keys before anything that
  // reads a bare letter as a command.
  if (termOpen) { handleTerminalKey(app, input, key); return; }
  // The conversation is never focused, so its controls hang off cmd (super)
  // and work from wherever you are — mid-sentence in the composer included.
  // shift makes a scroll a page. cmd needs the kitty protocol; pgup/pgdn
  // below is the fallback where it is unavailable.
  if (key.super && !key.ctrl && !key.meta) {
    const ch = input.toLowerCase();
    const step = key.shift ? Math.max(1, Math.floor(transcriptH / 2)) : 1;
    if (key.upArrow || ch === "k") return scrollPane(app, -step);
    if (key.downArrow || ch === "j") return scrollPane(app, step);
    if (ch === "g") return scrollPane(app, key.shift ? 1e9 : -1e9);
    if (ch === "d") return void store.toggleDiff();
    if (ch === "o") return expandLastTool(app);
  }
  if ((key.pageUp || key.pageDown) && (pane === "diff" || state.focus === "composer")) return scrollPane(app, (key.pageUp ? -1 : 1) * Math.max(1, Math.floor(transcriptH / 2)));
  if (pane === "diff") {
    if (key.escape || input === "d" || input === "q") return void store.toggleDiff();
    if (key.upArrow || input === "k") return scrollPane(app, -1);
    if (key.downArrow || input === "j") return scrollPane(app, 1);
    if ((key.ctrl && input === "u")) return scrollPane(app, -Math.floor(transcriptH / 2));
    if ((key.ctrl && input === "d") || input === " ") return scrollPane(app, Math.floor(transcriptH / 2));
    if (input === "g") return scrollPane(app, -1e9);
    if (input === "G") return scrollPane(app, 1e9);
    if (key.tab) { /* fall through to focus cycling */ } else return;
  }
  // shift+tab cycles permission mode, the Claude Code idiom. Ordered so
  // bypass is two presses from default.
  if (key.tab && key.shift) {
    const t = state.view?.thread;
    if (!t) { store.notify("open a thread first", "error"); return; }
    const i = PERMISSION_CYCLE.indexOf(t.permissionMode);
    const next = PERMISSION_CYCLE[(i + 1) % PERMISSION_CYCLE.length]!;
    void store.setPermissionMode(t.id, next);
    return;
  }
  if (key.ctrl && input === "k") return palette(app);
  if (key.ctrl && input === "t") return store.toggleSidebar();
  if (key.ctrl && input === "o") return store.cycleLod();
  // ctrl+b, as in the Claude Code CLI: stop waiting on a tool call that is
  // taking too long. It keeps running and reports back when it is done.
  if (key.ctrl && input === "b") { void store.background(); return; }
  if (key.ctrl && input === "n") { void newThread(app); return; }
  // ctrl+r sends the newest message that did not send again. With none, the
  // key does nothing.
  if (key.ctrl && input === "r") { const m = store.failedSend(); if (m) store.retrySend(m.turnId); return; }
  // Tab completes the highlighted command before it cycles the focus. The
  // menu is only ever open with the composer focused and a command name in
  // the draft, so this costs the focus key nothing anywhere else.
  if (key.tab && !key.shift && menu && menu.rows.length > 0) { acceptMenu(app); return; }
  if (key.tab) {
    store.setFocus(sidebarVisible && state.focus === "composer" ? "sidebar" : "composer");
    return;
  }
  // The store's focus and not this render's, for the reason `useInput` gives.
  if (store.getState().focus === "sidebar") return handleSidebarKey(app, input, key);
  return handleComposerKey(app, input, key);
}

/**
 * The `!` command's screen takes every key, as a terminal does: esc is vim's,
 * ctrl+c is the program's interrupt, and an arrow is the program's to read.
 * One key is covey's, ctrl+`, and it puts the screen away without ending the
 * command. A chunk of plain text is a paste and goes in whole.
 */
function handleRunKey(app: AppCtx, input: string, key: Key) {
  const { store } = app;
  if (key.ctrl && input === "`") { store.toggleRun(); return; }
  const special = key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.return || key.escape || key.tab || key.backspace || key.delete || key.pageUp || key.pageDown || key.ctrl || key.meta;
  store.runInput(input.length > 1 && !special ? input : keyBytes(input, key));
}

/**
 * ctrl+c, which closes an overlay, stops the shell's command, empties the
 * draft, or arms the quit, in that order. Returns true when the key was
 * ctrl+c.
 */
function handleQuitKey(app: AppCtx, input: string, key: AppKey): boolean {
  const { draft, exit, quitArmed, quitTimer, setCaret, setDraft, setQuitArmed, state, store, termOpen } = app;
  if (!(key.ctrl && input === "c")) return false;
  if (state.overlay) { store.setOverlay(null); return true; }
  // In the shell ctrl+c is the shell's, as it is in any terminal: it stops
  // the command, and the reader who means to leave covey presses esc first.
  if (termOpen) { void store.interruptTerminal(); return true; }
  if (state.focus === "composer" && draft.length > 0) { setDraft(""); setCaret(0); return true; }
  if (quitArmed) { store.shutdown(); exit(); return true; }
  setQuitArmed(true); store.notify("press ctrl+c again to quit");
  if (quitTimer.current) clearTimeout(quitTimer.current);
  quitTimer.current = setTimeout(() => setQuitArmed(false), 1500);
  return true;
}

/**
 * The shell takes nearly every key, because it is a place to type (#10).
 *
 * Three idioms meet here and the order between them is the whole of it: a
 * shell's own keys (ctrl+c, ctrl+d, ctrl+l, ctrl+u, ↑ for the last command),
 * covey's one key for the pane (ctrl+`), and a pane's scroll. The scroll
 * takes shift and the page keys and leaves the bare arrows to the history,
 * because at a prompt ↑ means "what did I just run" in every shell there is.
 */
export function handleTerminalKey(app: AppCtx, input: string, key: AppKey) {
  const { state, store, transcriptH } = app;
  const term = state.terminal!;
  // The pane's own key, and esc, both put the transcript back. Neither ends
  // the shell: ctrl+d does that, as it does at any prompt.
  if (key.escape || (key.ctrl && input === "`")) return void store.toggleTerminal();
  if (key.ctrl && input === "d") {
    // Only on an empty line, which is the shell's own rule — otherwise ctrl+d
    // next to a half-typed command would throw the command away with it.
    if (term.draft === "" && !term.busy) return void store.endTerminal();
    return;
  }
  // ctrl+c is not here: `handleKey` takes it before the overlays, because
  // that is where covey's own quit is armed and the shell has to win there.
  if (key.ctrl && input === "l") return store.clearTerminal();
  if (key.ctrl && input === "u") return store.setTerminalDraft(term.draft.slice(term.caret), 0);
  if (key.ctrl && input === "k") return store.setTerminalDraft(term.draft.slice(0, term.caret), term.caret);
  if (key.ctrl && input === "a") return store.setTerminalDraft(term.draft, 0);
  if (key.ctrl && input === "e") return store.setTerminalDraft(term.draft, term.draft.length);
  if (key.ctrl && input === "w") {
    // Back over one word, readline's own ctrl+w. The boundary is whitespace
    // and nothing finer, because a path is one word at a shell prompt.
    const before = term.draft.slice(0, term.caret).replace(/\S+\s*$/, "");
    return store.setTerminalDraft(before + term.draft.slice(term.caret), before.length);
  }
  const page = Math.max(1, Math.floor(transcriptH / 2));
  if (key.pageUp) return scrollPane(app, -page);
  if (key.pageDown) return scrollPane(app, page);
  if (key.shift && key.upArrow) return scrollPane(app, -1);
  if (key.shift && key.downArrow) return scrollPane(app, 1);
  if (key.upArrow) return store.recallTerminal(-1);
  if (key.downArrow) return store.recallTerminal(1);
  if (key.leftArrow) return store.setTerminalDraft(term.draft, Ed.prevCaret(term.draft, term.caret));
  if (key.rightArrow) return store.setTerminalDraft(term.draft, Ed.nextCaret(term.draft, term.caret));
  if (key.return) return void store.sendTerminal();
  if (key.backspace || key.delete) {
    if (term.caret === 0) return;
    const from = Ed.prevCaret(term.draft, term.caret);
    return store.setTerminalDraft(term.draft.slice(0, from) + term.draft.slice(term.caret), from);
  }
  // A chunk of several characters is a paste, and it goes in whole — there is
  // no chip here, because a shell prompt is one line and a pasted command is
  // the line. A newline inside it submits, which is what a terminal does.
  if (input && !key.ctrl && !key.meta && !key.super) {
    const text = input.replace(/\r/g, "\n");
    if (text.includes("\n")) {
      const [first, ...rest] = text.split("\n");
      store.setTerminalDraft(term.draft.slice(0, term.caret) + (first ?? "") + term.draft.slice(term.caret), term.caret + (first ?? "").length);
      void store.sendTerminal();
      const tail = rest.join("\n").replace(/\n+$/, "");
      if (tail) store.setTerminalDraft(tail, tail.length);
      return;
    }
    return store.setTerminalDraft(term.draft.slice(0, term.caret) + text + term.draft.slice(term.caret), term.caret + text.length);
  }
}

/**
 * esc in the composer, which is the last of its five jobs: the overlay, the
 * diff pane and the `/` menu have all passed on the key before this runs.
 * The draft is never written here — ctrl+c is the only key that empties it.
 */
export function handleEscape(app: AppCtx) {
  const { armedAt, interruptedAt, pending, state, store } = app;
  const running = state.view?.thread?.latestTurn?.state === "running";
  switch (rewindAction({
    running,
    pending: !!pending,
    sinceInterruptMs: Date.now() - interruptedAt.current,
    sinceArmMs: Date.now() - armedAt.current,
  })) {
    case "interrupt":
      interruptedAt.current = Date.now();
      armedAt.current = 0; // stopping work is not half of a chord
      return void store.interrupt();
    case "arm":
      armedAt.current = Date.now();
      return store.notify("press esc again to rewind");
    case "open":
      armedAt.current = 0;
      return openRewind(app);
    case "none":
      return;
  }
}

/**
 * Which turn to rewind to, then a confirmation, then the daemon does the
 * work. ctrl+k and esc esc both come here: two routes, one action. A rewind
 * discards work and rewrites the working tree, so the confirmation stays
 * whichever route opened it.
 */
export function openRewind(app: AppCtx) {
  const { openPick, state, store } = app;
  const t = state.view?.thread;
  const turns = [...(state.view?.items.values() ?? [])].filter((i): i is UserMessageItem => i.kind === "user" && !!i.turnId && !i.queued && !i.folded).sort((a, b) => b.seq - a.seq);
  if (!t || turns.length === 0) return store.notify("no turns to revert", "error");
  return openPick("Revert to before which turn?", turns.map((u) => ({ id: u.turnId!, label: cutTo(u.text.split("\n")[0]!, 70), hint: new Date(u.createdAt).toLocaleTimeString() })), (turnId) => {
    const u = turns.find((x) => x.turnId === turnId)!;
    openPick(`Revert files and conversation to before "${cutTo(u.text, 40)}"?`, [{ id: "no", label: "Cancel" }, { id: "yes", label: "Revert — this turn and everything after it are discarded" }], (ans) => {
      store.setOverlay(null);
      if (ans === "yes") void store.revertTurn(t.id, turnId);
    });
  });
}
