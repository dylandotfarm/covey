import { type Attachment } from "@covey/protocol";
import { type FailedDrop, applyDrop, type LargeDrop, uploadDrop, type TaggedAttachment, droppedPathText, splitDropJoin, readDroppedFiles, readSplitDrop, isDrop, isDirectoryDrop, type DropResult, readClipboardText, readClipboard } from "../attachments.js";
import * as Ed from "../editor.js";
import { splitInFlight, inFlightNotice, largeDropPrompt, uploadingLabel, keepTagged, revealDrop, pastedAlready, revealPaste, chipsPaste, applyPaste, pasteLines } from "@covey/client";
import type { AppCtx, PasteSeam } from "./model.js";
import { applyEdit } from "./composer.js";

/**
 * How long a pasted chunk waits for the rest of itself.
 *
 * A terminal may write one dropped path in two goes, and the halves come back
 * to back — a write apart, a paint apart, not a thought apart. A second is far
 * longer than that and still far shorter than the pause before a person pastes
 * a second, unrelated thing, so the seam covers the split without ever joining
 * two pastes a person meant to keep apart.
 */
export const PASTE_SEAM_MS = 1000;

/**
 * Put the files into the sentence as tags, at the caret. Both ways in — a
 * drop and a clipboard paste — come through here, so both read the same.
 * `unreadable` names the dropped files that did not attach; each gets a chip
 * of its own, so the drop never leaves a path on the screen (#85).
 *
 * @returns false when the drop held nothing at all.
 */
/**
 * The tags standing in the draft for a chip: a drop, attached or not, and a
 * block of text held aside. One list, because a chip is one chip to the
 * reader — one key takes it out, one step walks over it — whatever stands
 * behind it.
 */
export function chipTags(app: AppCtx): string[] {
  const { state, store } = app;
  if (!state.view) return [];
  const id = state.view.threadId;
  return [...new Set([...store.attachments(id).map((a) => a.tag), ...store.pastes(id).map((p) => p.tag)])];
}

export function attach(app: AppCtx, attachments: Attachment[], failed: FailedDrop[] = [], base: Ed.EditState = { value: app.draft, caret: app.caret }, paths = ""): boolean {
  const { pasteSeam, state, store } = app;
  if ((attachments.length === 0 && failed.length === 0) || !state.view) return false;
  const drop = applyDrop(base.value, base.caret, attachments, store.attachments(state.view.threadId), failed, paths);
  store.setAttachments(state.view.threadId, drop.attachments);
  applyEdit(app, { value: drop.value, caret: drop.caret });
  pasteSeam.current = null;
  return true;
}

/**
 * Put files into the draft after an await — the one upload path (#135).
 *
 * `attach` reads the draft out of the render that made it, which is right for
 * a key the reader pressed and wrong for an upload that took a minute: they
 * have had that minute to type. So the draft comes from the store, which the
 * effect above keeps in step, and the tags go on the *end* rather than at a
 * caret the reader has since moved — the rule the page and the phone already
 * follow, for the same reason.
 *
 * It paints only while that thread is still the one on screen. The draft is
 * written either way, so a reader who walked away comes back to the chip.
 *
 * `paths` is the text the drop came from, and it is not optional in spirit:
 * a chip with no paths can never match a chunk that names one, so without it
 * `revealDrop` answers null, the paste falls through to `readDroppedFiles`,
 * and the reader's gesture for *undoing* a drop becomes the gesture that
 * uploads the whole file a second time.
 */
export function attachLater(app: AppCtx, threadId: string, attachments: Attachment[], paths = ""): void {
  const { store } = app;
  if (attachments.length === 0) return;
  const text = store.draft(threadId);
  const drop = applyDrop(text, text.length, attachments, store.attachments(threadId), [], paths);
  store.setAttachments(threadId, drop.attachments);
  store.setDraft(threadId, drop.value);
  if (store.state.selected?.threadId === threadId) applyEdit(app, { value: drop.value, caret: drop.caret });
}

/**
 * Ask the reader about the files of a drop covey will not carry inline, and
 * on a yes send them to the daemon that holds the thread.
 *
 * The question is `largeDropPrompt`'s, so the terminal, the page and the
 * phone all ask it in the same words. The upload is this client's own, and
 * streams the file off the disk: the ceiling is a question about a worktree's
 * disk and about the reader's patience, never about memory.
 *
 * `cut` is the draft with the text of this drop taken out, for the one case
 * where nothing else has taken it out: a path the terminal wrote in two goes
 * leaves its front half in the draft, and `attach` only cuts that when it had
 * a file of its own to chip.
 *
 * It is applied as the question *opens*, whatever the answer. A drop covey
 * asked about leaves the draft as it stood before the drop either way, which
 * is already what the whole-chunk case does — the path never went in there at
 * all. The other way round was worse than the refusal it replaced: a cancel
 * left `see /tmp/shots/`, the front half of a path and no file, where the old
 * refusal left a chip naming the file and its size.
 *
 * @returns true when there was something to ask about, so the caller stops
 *   rather than falling through to putting the chunk in the draft as text —
 *   a dropped video must not read as a path nobody wrote.
 */
export function askLarge(app: AppCtx, large: LargeDrop[], paths = "", cut?: Ed.EditState): boolean {
  const { openPick, pasteSeam, state, store, uploading, viewFileBase } = app;
  if (large.length === 0 || !state.view) return false;
  const { threadId } = state.view;
  // The drop is consumed from here down: every way out below answers true,
  // so the cut goes in now rather than beside the pick. It used to sit lower,
  // and then a *split* re-drop of a file already going up left the front half
  // of its path in the draft — which is the shape this function's own rule
  // rules out, and the thing the cut exists to prevent.
  //
  // Both halves of it: the state, because that is what paints, and the store,
  // because `attachLater` reads the draft from there and an upload can finish
  // before a React effect does.
  if (cut) {
    store.setDraft(threadId, cut.value);
    applyEdit(app, cut);
    pasteSeam.current = null;
  }
  // A file already on its way up is not a new drop: `splitInFlight` holds
  // that rule, and the window it closes is the one where there is no chip
  // for `revealDrop` to match yet.
  const { waiting, already } = splitInFlight(large, uploading.current);
  if (already.length > 0) {
    store.notify(inFlightNotice(already));
    if (waiting.length === 0) return true;
  }
  const prompt = largeDropPrompt(waiting);
  if (!prompt) return true;
  // The thread's *own* machine serves the route, which is the same address
  // and token a shown file is read back from (`viewFileBase`).
  const base = viewFileBase;
  if (!base) {
    store.notify(`covey has no address for the machine this thread runs on, so ${waiting.length === 1 ? waiting[0]!.name : "those files"} cannot go up`, "error");
    return true;
  }
  openPick(prompt.title, [
    { id: "no", label: "Cancel", hint: "nothing is sent" },
    { id: "yes", label: prompt.accept, hint: prompt.short },
  ], (id) => {
    store.setOverlay(null);
    if (id === "yes") void sendLarge(app, threadId, base, waiting, paths);
  });
  return true;
}

/** Upload each confirmed file, one at a time, and chip what arrived. */
export async function sendLarge(app: AppCtx, threadId: string, base: string, large: LargeDrop[], paths: string): Promise<void> {
  const { store, uploading } = app;
  const done: Attachment[] = [];
  // Every file of this yes is marked before the first byte of the first one
  // goes, not as its own turn comes round: re-drop the third file while the
  // first is still uploading and an unmarked one reads as a fresh drop,
  // which is the double upload `splitInFlight` exists to stop, one file
  // along. Each is unmarked again as it lands, so the set stays honest.
  for (const f of large) uploading.current.add(f.path);
  for (const f of large) {
    let said = 0;
    try {
      done.push(await uploadDrop(f, base, threadId, (sent, total) => {
        // A notice lives four seconds, so saying where the upload is also
        // keeps the row alive. Twice a second at most: a paint is this
        // client's dearest act and nothing else on the screen is moving.
        const now = Date.now();
        if (now - said < 500 && sent < total) return;
        said = now;
        store.notify(uploadingLabel(f.name, sent, total));
      }));
    } catch (e) {
      store.notify((e as { message?: string } | null)?.message ?? String(e), "error");
    } finally {
      // Whatever happened: a file nothing is carrying must be droppable
      // again, or one failure would refuse that path for the session.
      uploading.current.delete(f.path);
    }
  }
  if (done.length === 0) return;
  attachLater(app, threadId, done, paths);
  store.notify(done.length === 1 ? `${done[0]!.name} is on the machine` : `${done.length} files are on the machine`, "success");
}

/**
 * Put the path back where its chip stands, and let the file go with it.
 *
 * The chip is the only record of the file, so taking the chip out is what
 * drops it: `keepTagged` reads the draft covey is about to paint and keeps
 * the files whose tag is still in it.
 */
export function reveal(app: AppCtx, shown: { value: string; caret: number }, live: TaggedAttachment[]) {
  const { pasteSeam, state, store } = app;
  store.setAttachments(state.view!.threadId, keepTagged(shown.value, live));
  applyEdit(app, shown);
  pasteSeam.current = null;
}

/**
 * The drop half of `pasteText`: give back a chip whose path the chunk names
 * again, or attach the files the chunk names, whole or joined onto the seam.
 * The reveal comes before any read, and the whole chunk before the join.
 *
 * @returns true when the chunk was handled here, so the caller stops rather
 *   than putting the chunk in the draft as text.
 */
function pasteDrop(app: AppCtx, raw: string, seam: PasteSeam | null): boolean {
  const { caret, draft, state, store } = app;
  if (!state.view) return false;
  const live = store.attachments(state.view.threadId);
  // The paths this chunk names, read once: it is what decides a reveal and
  // what a chip records, and the two must never disagree.
  const paths = droppedPathText(raw);
  // The same path pasted again gives the path back: the chip becomes the
  // text it stood for, where it stands. It is the only way back from a
  // file to the path that names it, and it is the rule a block of pasted
  // text already follows below (`revealPaste`). Before the read, because
  // the file is already attached and reading it again is megabytes for a
  // chip covey is about to take out.
  const back = revealDrop(draft, paths, live);
  if (back) { reveal(app, back, live); return true; }
  // A path the terminal wrote in two goes (#130) is one path the second
  // time it is pasted as well, so the join reveals as readily as the whole
  // chunk — and the half standing in the draft goes with it.
  const join = seam ? splitDropJoin(seam.value.slice(0, seam.caret), raw) : null;
  if (join) {
    const cut = seam!.value.slice(0, join.start) + seam!.value.slice(seam!.caret);
    const backJoin = revealDrop(cut, droppedPathText(join.text), live);
    if (backJoin) { reveal(app, backJoin, live); return true; }
  }
  const whole = readDroppedFiles(raw);
  const split = seam ? readSplitDrop(seam.value.slice(0, seam.caret), raw) : null;
  // A directory that exists is also what the front half of a cut path
  // leaves behind, so a join that names a file beats it (#130). Anything
  // else the chunk reads as on its own is what the reader dropped.
  if (isDrop(whole) && !(split && isDirectoryDrop(whole))) {
    report(app, whole);
    // The small files chip now and the large ones wait on the reader, so a
    // drop of one of each is not held up by the question about the other.
    const did = attach(app, whole.attachments, whole.failed, { value: draft, caret }, paths);
    if (askLarge(app, whole.large, paths) || did) return true;
  }
  if (split) {
    report(app, split.drop);
    const cut = { value: seam!.value.slice(0, split.start) + seam!.value.slice(seam!.caret), caret: split.start };
    const did = attach(app, split.drop.attachments, split.drop.failed, cut, droppedPathText(split.text));
    if (askLarge(app, split.drop.large, droppedPathText(split.text), did ? undefined : cut) || did) return true;
  }
  return false;
}

/**
 * Put a pasted chunk into the draft. A drag-and-drop arrives as a paste of
 * the file's path, so a chunk that names files becomes attachments; anything
 * else is ordinary text.
 *
 * A chunk that is not a drop may still be the *rest* of one: a terminal is
 * free to write one dropped path in two goes, and the first go is already in
 * the draft as text. So the chunk is tried again against that text while the
 * seam is open, and a join that names a file takes the text back out of the
 * draft (#130). The seam is open only for the moment after a paste that
 * nothing has edited since, so a path a person typed an hour ago cannot eat
 * the next paste.
 *
 * `textOnly` is the reader asking for the text and nothing else
 * (shift+cmd+v): no path is read, no file is attached, and a path they mean
 * to talk about stays a path. The chip for a long block still applies — that
 * is about the length of the text and not about files.
 */
export function pasteText(app: AppCtx, raw: string, textOnly = false) {
  const { caret, draft, pasteSeam, state, store } = app;
  // A key the reader pressed is not a terminal finishing a chunk, so a
  // text-only paste neither joins the seam nor leaves one: the clipboard
  // arrived whole, and joining it onto the chip of a paste a moment earlier
  // would leave one chip where the reader made two.
  const seam = textOnly ? null : openSeam(app);
  if (!textOnly && pasteDrop(app, raw, seam)) return;
  // Ordinary text. Normalise line endings and tabs first: what the draft
  // holds and what a chip holds are the one string, so what the reader sees
  // revealed is what the turn carries.
  const text = Ed.normalisePaste(raw);
  const held = state.view ? store.pastes(state.view.threadId) : [];
  // The same block pasted a second time shows the text the chip stands for.
  // Before the seam, because this is the one pair of pastes a person really
  // does make inside a second, and a join would make them one chip of twice
  // the lines instead.
  const again = state.view ? pastedAlready(draft, text, held) : null;
  if (again && state.view) {
    const shown = revealPaste(draft, again)!;
    store.setPastes(state.view.threadId, keepTagged(shown.value, held));
    applyEdit(app, shown);
    pasteSeam.current = null;
    return;
  }
  // A chunk that continues a chip is pasted again whole, from the draft that
  // pair started at, so a terminal that writes a block in two goes still
  // leaves one chip.
  const more = seam?.chip;
  const base = more ? more.from : { value: draft, caret };
  const all = more ? Ed.normalisePaste(more.raw + raw) : text;
  if (state.view && chipsPaste(all)) {
    const put = applyPaste(base.value, base.caret, all, held);
    store.setPastes(state.view.threadId, put.pastes);
    applyEdit(app, put);
    // Short: the bar shares its one row with the title, and a notice that
    // does not fit is cut from the middle (`barNotice`). The chip itself is
    // on the screen, so what the line is for is the way back from it.
    store.notify(`held ${pasteLines(all)} lines — paste again to show the text`);
    pasteSeam.current = textOnly ? null : { at: Date.now(), value: put.value, caret: put.caret, chip: { from: base, raw: more ? more.raw + raw : raw } };
    return;
  }
  const next = Ed.insert(base, all);
  applyEdit(app, next);
  pasteSeam.current = textOnly ? null : { at: Date.now(), ...next };
}

/**
 * Say what a drop could not attach. The chip in the draft carries the reason
 * in a few words; this carries the path and the way out (#132).
 */
export function report(app: AppCtx, drop: DropResult) {
  const { store } = app;
  for (const f of drop.failed) store.notify(f.message, "error");
  for (const w of drop.warnings) store.notify(w, "warning");
}

/**
 * The draft a split drop may join onto: the state the last pasted chunk left,
 * when it is still what the composer holds. Any key, any other edit and any
 * wait closes the seam, so the join can only ever finish a paste that is still
 * arriving.
 */
export function openSeam(app: AppCtx): PasteSeam | null {
  const { caret, draft, pasteSeam } = app;
  const seam = pasteSeam.current;
  if (!seam || Date.now() - seam.at > PASTE_SEAM_MS) return null;
  return seam.value === draft && seam.caret === caret ? seam : null;
}

/**
 * ctrl+v: attach whatever the clipboard holds (#124). A file and an image
 * attach; text goes back through the paste path, so a copied path becomes
 * the file it names rather than a path in the sentence.
 *
 * `textOnly` is shift+ctrl+v, and shift+cmd+v where the terminal hands the
 * key over: the clipboard as text alone. A copied file gives its path, text
 * gives itself, and nothing is attached — which is the whole point, because
 * sometimes the reader means to write *about* a file rather than send it.
 */
export function pasteClipboard(app: AppCtx, textOnly = false) {
  const { state, store } = app;
  if (!state.view) { store.notify("open a thread first (tab → sidebar → enter)"); return; }
  if (textOnly) {
    const { text, error } = readClipboardText();
    if (error) store.notify(error, "error");
    else if (text) pasteText(app, text, true);
    return;
  }
  const { attachments, failed, warnings, large, errors, text } = readClipboard();
  for (const e of errors) store.notify(e, "error");
  for (const f of failed) store.notify(f.message, "error");
  for (const w of warnings) store.notify(w, "warning");
  const did = attach(app, attachments, failed);
  if (askLarge(app, large) || did) return;
  if (text) pasteText(app, text);
}
