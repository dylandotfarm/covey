/**
 * The keys while an overlay is open: a pick, a prompt, the palette, and the
 * panels that hand their keys on to their own handlers.
 */
import { USAGE_WINDOWS, type PickOption } from "../store.js";
import { filterOptions } from "../components/Overlay.js";
import { type UsageGroupBy } from "@covey/protocol";
import type { AppCtx, AppKey } from "./model.js";
import { handleMediaKey } from "./preview.js";
import { handleRunKey } from "./runs.js";
import { handleSecretsKey } from "./secrets.js";

/** What `g` cycles through in the usage overlay. */
const USAGE_GROUPINGS: UsageGroupBy[] = ["thread", "project", "model", "machine"];

export function handleOverlayKey(app: AppCtx, input: string, key: AppKey) {
  const { ovCursor, ovFilterRef, ovToggle, setOvCursor, setOvFilter, setOvToggle, state, store } = app;
  const ov = state.overlay!;
  if (key.escape) {
    store.setOverlay(null);
    setOvFilter("");
    // A pick opened from the run panel goes back to it, rather than closing
    // the panel the reader was working in.
    if (ov.kind === "input" || ov.kind === "pick") ov.onCancel?.();
    return;
  }
  if (ov.kind === "media") return handleMediaKey(app, ov, input, key);
  if (ov.kind === "help" || ov.kind === "update") return;
  if (ov.kind === "run") return handleRunKey(app, ov, input, key);
  if (ov.kind === "secrets") return handleSecretsKey(app, ov, input, key);
  if (ov.kind === "usage") {
    const last = USAGE_WINDOWS.length - 1;
    if (key.leftArrow || input === "h") return void store.loadUsage(Math.max(0, ov.window - 1), ov.groupBy);
    if (key.rightArrow || input === "l") return void store.loadUsage(Math.min(last, ov.window + 1), ov.groupBy);
    if (input === "g") {
      const next = USAGE_GROUPINGS[(USAGE_GROUPINGS.indexOf(ov.groupBy) + 1) % USAGE_GROUPINGS.length]!;
      return void store.loadUsage(ov.window, next);
    }
    return;
  }
  if (ov.kind === "input") {
    // One rule, and it is the whole of #128: a newline with more of its
    // chunk behind it does not confirm. The newline that *ends* a chunk
    // does, so a paste with a trailing newline still confirms, and so does
    // the enter of a typist quick enough to share a chunk with their text.
    //
    // In a masked field the newline is content — a private key is a real
    // secret and has to paste whole. In a one-line field it is dropped, the
    // way a browser drops it, so the paste lands in the field entire instead
    // of submitting at its first line and again at its second.
    if (key.return && key.pasted) {
      if (ov.mask) setOvFilter((f) => f + "\n");
      return;
    }
    // Read the ref, not the state: inside a paste the state is a render old.
    // Trimmed, masked or not: a value pasted from a password manager often
    // carries a newline, and no credential wants the space around it.
    if (key.return) { ov.onSubmit(ovFilterRef.current.trim()); setOvFilter(""); return; }
    if (key.backspace || key.delete) { setOvFilter((f) => f.slice(0, -1)); return; }
    if (input && !key.ctrl && !key.meta) setOvFilter((f) => f + input);
    return;
  }
  // The ref again, and for the same reason: a paste that ends in a newline
  // would otherwise pick a row out of a list filtered by a render-old string.
  const list = ov.kind === "pick" ? filterOptions(ov.options, ovFilterRef.current) : [];
  const len = list.length;
  if (key.upArrow) return setOvCursor((c) => Math.max(0, c - 1));
  if (key.downArrow) return setOvCursor((c) => Math.min(len - 1, c + 1));
  if (key.tab && ov.kind === "pick" && ov.toggle) return setOvToggle((t) => !t);
  if (ov.kind === "pick" && ov.many) {
    // Space marks the row under the cursor; enter hands over every mark.
    if (input === " ") {
      const o = list[ovCursor] as PickOption | undefined;
      if (!o) return;
      const marked = new Set(ov.many.marked);
      if (marked.has(o.id)) marked.delete(o.id); else marked.add(o.id);
      store.setOverlay({ ...ov, many: { ...ov.many, marked } });
      return;
    }
    if (key.return) { setOvFilter(""); ov.many.onMany([...ov.many.marked]); return; }
  } else if (key.return) {
    const o = list[ovCursor] as PickOption | undefined;
    if (o && ov.kind === "pick") { setOvFilter(""); ov.onPick(o.id, ovToggle); }
    return;
  }
  if (key.backspace || key.delete) { setOvFilter((f) => f.slice(0, -1)); setOvCursor(0); return; }
  if (input && !key.ctrl && !key.meta) { setOvFilter((f) => f + input); setOvCursor(0); }
}
