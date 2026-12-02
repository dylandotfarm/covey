import { currentAsk, takeAnswer } from "../question.js";
import * as Ed from "../editor.js";
import { tagSpanAt, cutTag } from "../attachments.js";
import { stepHistory, sentMessages } from "../history.js";
import { acceptCommand } from "../commands.js";
import { acceptMention } from "../mentions.js";
import type { AppCtx, AppKey } from "./model.js";
import { handleEscape } from "./keys.js";
import { chipTags, pasteClipboard } from "./paste.js";

export function handleComposerKey(app: AppCtx, input: string, key: AppKey) {
  const { answerDraft, answersGiven, caret, draft, editorRows, menu, pending, questionCursor, setAnswerDraft, setAnswersGiven, setCaret, setDraft, setMenuClosed, setMenuIndex, setQuestionCursor, setWalk, state, store, walk } = app;
  const running = state.view?.thread?.latestTurn?.state === "running";
  // While the `/` menu is open it takes the keys that mean "choose", and
  // nothing else: every other key edits the draft, and editing the draft is
  // what filters the list.
  if (menu) {
    if (key.escape) { setMenuClosed(true); return; }
    if (menu.rows.length > 0) {
      if (key.upArrow) { setMenuIndex(Math.max(0, menu.index - 1)); return; }
      if (key.downArrow) { setMenuIndex(Math.min(menu.rows.length - 1, menu.index + 1)); return; }
      if (key.return && !key.shift && !key.ctrl && !key.meta && !key.super) { acceptMenu(app); return; }
    }
  }
  if (key.escape) { handleEscape(app); return; }
  if (pending) {
    if (pending.kind === "approval") {
      if (input === "y") return void store.respondApproval("allow");
      if (input === "a") return void store.respondApproval("allow", true);
      if (input === "n") return void store.respondApproval("deny");
      return;
    }
    if (pending.kind === "question") {
      // Answers use their own buffer, never the composer draft — otherwise
      // whatever you were part-way through typing is consumed as the answer
      // and lost. This branch returns unconditionally so `draft` survives.
      // One question at a time: the keys below always act on the question the
      // user has reached, and only the last answer sends the set.
      const opts = currentAsk(pending, answersGiven)?.options ?? [];
      const customRow = opts.length;
      const take = (a: string) => {
        const { answered, send } = takeAnswer(pending, answersGiven, a);
        setAnswersGiven(answered);
        setAnswerDraft("");
        setQuestionCursor(0);
        if (send) void store.respondQuestion(send);
      };
      // Functional updates throughout: a batched chunk is replayed character
      // by character here, so reading state from the closure would let each
      // replay clobber the last instead of accumulating.
      if (key.upArrow) { setQuestionCursor((c) => Math.max(0, c - 1)); return; }
      if (key.downArrow) { setQuestionCursor((c) => Math.min(customRow, c + 1)); return; }
      if (key.return) {
        if (questionCursor < opts.length) { take(opts[questionCursor]!.label); return; }
        const a = answerDraft.trim();
        if (a) take(a);
        return;
      }
      if (answerDraft.length === 0 && /^[1-9]$/.test(input) && Number(input) <= opts.length) {
        take(opts[Number(input) - 1]!.label);
        return;
      }
      if (key.backspace || key.delete) { setAnswerDraft((d) => d.slice(0, -1)); return; }
      if (input && !key.ctrl && !key.meta && !key.super) {
        setQuestionCursor(customRow);
        setAnswerDraft((d) => d + input);
      }
      return;
    }
    return;
  }
  // Enter sends; any modifier on Return means "newline" instead. Shift+Enter
  // only reaches us when the kitty keyboard protocol is active (see
  // index.tsx) — ctrl+j is the universal fallback.
  if (key.return && !key.shift && !key.ctrl && !key.meta && !key.super) {
    if (!state.view) { store.notify("open a thread first (tab → sidebar → enter)"); return; }
    const text = draft.trim();
    // An image on its own is a legitimate turn: its tag is the whole text.
    if (!text) return;
    void store.sendTurn(text);
    if (running) store.notify("sent — the agent picks it up at its next tool call");
    setDraft(""); setCaret(0);
    return;
  }
  if ((key.ctrl && input === "j") || (key.return && (key.shift || key.meta || key.super))) return insert(app, "\n");
  if (key.backspace || key.delete) {
    // An attachment has no key of its own: delete its tag out of the draft.
    // cmd (super) = line-scoped, alt (meta) = word-scoped, bare = one char.
    const st = { value: draft, caret };
    const fwd = key.delete;
    if (key.super) return applyEdit(app, fwd ? Ed.deleteToLineEnd(st) : Ed.deleteToLineStart(st));
    if (key.meta) return applyEdit(app, fwd ? Ed.deleteWordForward(st) : Ed.deleteWordBack(st));
    // A chip is one thing on the screen, so it is one key to delete. Without
    // this the reader spells `[Screenshot 2026-09-22 at 8.48.31 PM.png]` out
    // backwards, and a chip half deleted is a file silently dropped.
    const span = tagSpanAt(draft, caret, chipTags(app), !fwd);
    if (span) return applyEdit(app, cutTag(draft, span));
    return applyEdit(app, fwd ? Ed.deleteForward(st) : Ed.deleteBack(st));
  }
  // A chip is one thing on the screen, so it is one step to walk over: the
  // caret goes to the far side of it rather than through forty characters of
  // a name the reader cannot edit anyway. The word and line keys keep their
  // own meaning — they are how the caret gets past a chip to its middle.
  if (key.leftArrow || key.rightArrow) {
    const fwd = !!key.rightArrow;
    if (!key.meta && !key.super) {
      const span = tagSpanAt(draft, caret, chipTags(app), !fwd);
      if (span) return setCaret(fwd ? span.end : span.start);
    }
    if (fwd) return setCaret(key.meta ? Ed.wordEnd(draft, caret) : key.super ? Ed.lineEnd(draft, caret) : Math.min(draft.length, caret + 1));
    return setCaret(key.meta ? Ed.wordStart(draft, caret) : key.super ? Ed.lineStart(draft, caret) : Math.max(0, caret - 1));
  }
  // Move by *visual* row so a wrapped paragraph steps line by line. Only
  // from the first row up, or the last row down, do the keys leave the draft
  // and walk the messages this thread has sent. That walk fills the draft
  // and does nothing else — it is not a rewind (`history.ts`).
  if (key.upArrow || key.downArrow) {
    const dir: -1 | 1 = key.upArrow ? -1 : 1;
    const step = stepHistory(sentMessages(state.view?.items.values() ?? []), walk, draft, caret, editorRows, dir);
    if (step.kind === "recall") { setDraft(step.draft); setCaret(step.caret); setWalk(step.walk); return; }
    return setCaret(Ed.moveVisualRow({ value: draft, caret }, editorRows, dir));
  }
  // Terminals that don't send a modified arrow for alt+←/→ send the readline
  // escapes instead (macOS Terminal ships that mapping), so honour both.
  if (key.meta && input === "b") return setCaret(Ed.wordStart(draft, caret));
  if (key.meta && input === "f") return setCaret(Ed.wordEnd(draft, caret));
  if (key.ctrl && input === "a") return setCaret(Ed.lineStart(draft, caret));
  if (key.ctrl && input === "e") return setCaret(Ed.lineEnd(draft, caret));
  if (key.ctrl && input === "u") return applyEdit(app, Ed.deleteToLineStart({ value: draft, caret }));
  if (key.ctrl && input === "w") return applyEdit(app, Ed.deleteWordBack({ value: draft, caret }));
  // Terminals paste with cmd+v (macOS) or ctrl+shift+v (Linux) and send the
  // TUI nothing at all when the clipboard holds an image, so ctrl+v is free
  // for covey to read the clipboard itself.
  //
  // cmd+v does the same wherever the terminal hands it over. Most macOS
  // terminals keep it for their own paste and covey never sees it, but the
  // ones that speak the kitty keyboard protocol send it — the same route
  // cmd+backspace already arrives by — and on a Mac cmd+v is the key a
  // person reaches for. Taking it costs nothing where it never arrives, and
  // covey's own read is the better answer where it does: the terminal's
  // paste can only ever deliver text.
  // With shift, the same key reads the clipboard as *text*: a path stays a
  // path instead of becoming the file it names. The terminal's own paste
  // cannot offer this — it hands covey the characters and no modifier — so
  // the key is only here where the kitty protocol carries one. `paste the
  // path again` is the route every terminal has (`revealDrop`).
  if ((key.ctrl || key.super) && key.shift && input.toLowerCase() === "v") return pasteClipboard(app, true);
  if ((key.ctrl || key.super) && input === "v") return pasteClipboard(app);
  if (input && !key.ctrl && !key.meta && !key.super) insert(app, input);
}

/**
 * Take the highlighted row. A command replaces the whole draft, because the
 * menu is only open while the draft is the command name; a file replaces the
 * `@word` the caret is in, wherever in the sentence that is.
 */
export function acceptMenu(app: AppCtx) {
  const { commandItems, draft, mention, mentionItems, menu, menuKind } = app;
  if (!menu) return;
  if (menuKind === "command") {
    const c = commandItems[menu.index];
    if (c) applyEdit(app, acceptCommand(c));
    return;
  }
  const e = mentionItems[menu.index];
  if (e && mention) applyEdit(app, acceptMention(draft, mention, e));
}

export function applyEdit(app: AppCtx, next: Ed.EditState) {
  const { setCaret, setDraft } = app; setDraft(next.value); setCaret(next.caret); }

export function insert(app: AppCtx, s: string) {
  const { caret, draft } = app; applyEdit(app, Ed.insert({ value: draft, caret }, s)); }
