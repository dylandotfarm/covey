import { setupPickLine } from "@covey/client";
import type { SetupRow } from "@covey/protocol";
import { isLoopbackUrl, machineLabel, runPaneSize, type PickOption } from "../store.js";
import type { AppCtx } from "./model.js";

/**
 * The setup checklist as a pick (#252): one row per tool, and enter on a row
 * does its one action. A row with a `!` command runs it in the covey chat, so
 * the tool's own login takes the credential and the chat hears how it went.
 * A row with no command says what to do instead, because a pick that does
 * nothing on enter reads as a broken pick.
 */
export function openSetupPick(app: AppCtx, machine: string, rows: SetupRow[]): void {
  const { openPick, state, store } = app;
  const options: PickOption[] = rows.map((r) => ({
    id: r.id,
    label: setupPickLine(r),
    hint: "",
  }));
  // The title says once what enter does, so each row keeps its width for the
  // `!` command (#321).
  openPick(`Set up ${machineLabel(state, machine)}: enter runs a row's ! command in the covey chat`, options, (id) => {
    const row = rows.find((r) => r.id === id);
    store.setOverlay(null);
    if (!row || row.ok) return;
    if (row.command) { void store.runSetupCommand(machine, row.command, runPaneSize(app.mainW, app.transcriptH)); return; }
    store.notify(`${row.label}: ${row.hint ?? row.detail}`, "warning");
  });
}

/** The machine the palette's setup row reads: the row under the cursor, else this machine, else the first one connected. */
export function setupMachine(app: AppCtx): string | null {
  const { contextMachine, state } = app;
  const connected = state.order.filter((k) => state.machines.get(k)?.conn === "connected");
  if (contextMachine && connected.includes(contextMachine)) return contextMachine;
  return connected.find(isLoopbackUrl) ?? connected[0] ?? null;
}
