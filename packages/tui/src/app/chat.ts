import { CHAT_CHOOSE, CHAT_OFFLINE, chatAwayError, chatTarget } from "@covey/client";
import { chatMachines, chatRow, machineLabel } from "../store.js";
import type { AppCtx } from "./model.js";

/**
 * The covey title row was selected (#247): open the fleet's covey chat. The
 * machine that holds it is asked; with none, the one machine there is; with
 * several, the reader picks, because the chat's files and its admin tier stay
 * on the machine it starts on.
 */
export function openChatRow(app: AppCtx): void {
  const { openPick, state, store } = app;
  const row = chatRow(state);
  // Already known: the chat opens like any thread, with no call to make it.
  if (row.thread && row.machine) {
    if (state.selected?.machine !== row.machine || state.selected.threadId !== row.thread.id) void store.select({ machine: row.machine, threadId: row.thread.id });
    store.setFocus("composer");
    return;
  }
  const target = chatTarget(chatMachines(state, row.fleet!), row.fleet!);
  if (target.kind === "none") { store.notify(CHAT_OFFLINE, "warning"); return; }
  if (target.kind === "away") { store.notify(chatAwayError(machineLabel(state, target.key)), "warning"); return; }
  if (target.kind === "open") { void store.openChat(target.key); return; }
  openPick(CHAT_CHOOSE, target.keys.map((key) => ({ id: key, label: machineLabel(state, key) })), (key) => {
    store.setOverlay(null);
    void store.openChat(key);
  });
}
