import { chatAwayError, chatChoose, chatOfflineError, chatTarget } from "@covey/client";
import { isChatProject } from "@covey/protocol";
import { chatMachines, chatRow, fleetMachines, machineFleet, machineLabel, rowChatScope, type SidebarRow } from "../store.js";
import type { AppCtx } from "./model.js";

/**
 * The covey title row, a fleet row or a project row was selected: open its
 * chat (#247). The machine that holds it is asked; with none, the one machine
 * there is; with several, the reader picks, because the chat's files and its
 * admin tier stay on the machine it starts on.
 */
export function openChatRow(app: AppCtx, at?: SidebarRow): void {
  const { openPick, state, store } = app;
  const row = at ?? chatRow(state);
  const scope = rowChatScope(row);
  if (!scope) return;
  const held = row.kind === "chat" ? (row.thread ? { machine: row.machine, thread: row.thread } : undefined) : row.chat;
  // Already known: the chat opens like any thread, with no call to make it.
  if (held) {
    if (state.selected?.machine !== held.machine || state.selected.threadId !== held.thread.id) void store.select({ machine: held.machine, threadId: held.thread.id });
    store.setFocus("composer");
    return;
  }
  const target = chatTarget(chatMachines(state), scope);
  if (target.kind === "none") { store.notify(chatOfflineError(scope), "warning"); return; }
  if (target.kind === "away") { store.notify(chatAwayError(machineLabel(state, target.key), scope), "warning"); return; }
  if (target.kind === "open") { void store.openChat(target.key, { scope }); return; }
  openPick(chatChoose(scope), target.keys.map((key) => ({ id: key, label: machineLabel(state, key) })), (key) => {
    store.setOverlay(null);
    void store.openChat(key, { scope });
  });
}

/** The chat a move is about: the one on the screen, else the covey chat. */
function chatToMove(app: AppCtx): { machine: string; threadId: string } | null {
  const { state } = app;
  const open = state.view?.thread;
  if (open && isChatProject(state.machines.get(state.view!.machine)?.projects.get(open.projectId))) return { machine: state.view!.machine, threadId: open.id };
  const row = chatRow(state);
  return row.thread && row.machine ? { machine: row.machine, threadId: row.thread.id } : null;
}

/**
 * Move a chat to another machine of its fleet (#270). The reader names the
 * machine, the plan refuses by name, and the reader is asked once with the
 * plan's own words before anything is copied. The TUI refuses a chat that is
 * working, as it refuses to move a busy thread.
 */
export function moveChatRow(app: AppCtx): void {
  const { openPick, state, store } = app;
  const chat = chatToMove(app);
  if (!chat) { store.notify("there is no covey chat to move yet: open it first", "warning"); return; }
  const from = chat.machine;
  // The fleet's machines only: a chat moves inside its fleet, and the plan refuses another by name.
  const targets = fleetMachines(state, machineFleet(state, from)).filter((k) => k !== from && state.machines.get(k)?.conn === "connected");
  if (targets.length === 0) { store.notify("no other machine of this fleet is connected, so the chat has nowhere to move", "warning"); return; }
  openPick("Move the chat to which machine?", targets.map((key) => ({ id: key, label: machineLabel(state, key) })), (to) => {
    const plan = store.planChatMove(from, to, chat.threadId);
    if ("error" in plan) { store.setOverlay(null); store.notify(plan.error, "error"); return; }
    openPick(plan.summary, [{ id: "no", label: "Cancel" }, { id: "yes", label: `Move the chat to ${machineLabel(state, to)}` }], (id) => {
      store.setOverlay(null);
      if (id === "yes") void store.moveChat(from, to, chat.threadId);
    });
  });
}
