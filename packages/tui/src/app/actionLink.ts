/**
 * Click on an action link (#277).
 *
 * The click is the reader's act, and covey still asks once: the question names
 * the action as its manifest labels it and the machine it runs on, never the
 * words of the reply that offered it. The daemon runs the command the manifest
 * names, so what is asked here is all there is to run.
 */
import { actionPrompt } from "@covey/client";
import type { AppCtx } from "./model.js";

export function clickAction(app: AppCtx, id: string) {
  const { linkCtx, openPick, state, store } = app;
  const action = linkCtx.actions?.get(id);
  const machine = state.view?.machine;
  const thread = state.view?.thread;
  if (!action || !machine || !thread) { store.notify("that action is not available here", "error"); return; }
  const where = state.machines.get(machine)?.info?.name ?? "this machine";
  const question = actionPrompt(action, where);
  openPick(question.title, [
    { id: "no", label: "Cancel" },
    { id: "yes", label: `Run ${action.label}`, hint: `the extension ${action.extension}` },
  ], (pick) => {
    store.setOverlay(null);
    if (pick === "yes") void store.runAction(machine, thread.id, action.label, id);
  });
}
