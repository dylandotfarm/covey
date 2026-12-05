import { CHAT_CHOOSE, CHAT_OFFLINE, chatAwayError, chatTarget } from "@covey/client";
import { chatMachines, chatRow, fleetMachines, machineLabel } from "../store.js";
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

/**
 * Move the covey chat to another machine of its fleet (#270). The reader names
 * the machine, the plan refuses by name, and the reader is asked once with the
 * plan's own words before anything is copied. The TUI refuses a chat that is
 * working, as it refuses to move a busy thread.
 */
export function moveChatRow(app: AppCtx): void {
  const { openPick, state, store } = app;
  const row = chatRow(state);
  if (!row.thread || !row.machine) { store.notify("there is no covey chat to move yet: open it first", "warning"); return; }
  const from = row.machine;
  // The fleet's machines only: a chat belongs to its fleet, and the plan refuses another by name.
  const targets = fleetMachines(state, row.fleet!).filter((k) => k !== from && state.machines.get(k)?.conn === "connected");
  if (targets.length === 0) { store.notify("no other machine of this fleet is connected, so the covey chat has nowhere to move", "warning"); return; }
  openPick("Move the covey chat to which machine?", targets.map((key) => ({ id: key, label: machineLabel(state, key) })), (to) => {
    const plan = store.planChatMove(from, to);
    if ("error" in plan) { store.setOverlay(null); store.notify(plan.error, "error"); return; }
    openPick(plan.summary, [{ id: "no", label: "Cancel" }, { id: "yes", label: `Move the covey chat to ${machineLabel(state, to)}` }], (id) => {
      store.setOverlay(null);
      if (id === "yes") void store.moveChat(from, to);
    });
  });
}
