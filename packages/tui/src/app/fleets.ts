/**
 * The fleets: which one an act belongs to, and the picks and prompts that
 * add a machine to one, make one, rename one, and open its panel.
 */
import { machineFleet, type PickOption, fleetMachines, fleetRowKey } from "../store.js";
import { DEFAULT_FLEET, isDefaultFleet, fleetKey, fleetNameError } from "@covey/client";
import type { AppCtx } from "./model.js";
import { addProject } from "./projects.js";

/**
 * Which fleet an act belongs to: the row under the cursor, else the machine
 * the open thread is on, else the default fleet.
 *
 * Everything a fleet scopes — the repositories offered for a new project,
 * the machines a clone goes to, where a run places — is read from here, so
 * one rule says it once.
 */
export function contextFleet(app: AppCtx): string {
  const { contextMachine, currentRow, state } = app;
  const row = currentRow;
  if (row?.fleet) return row.fleet;
  if (row?.machine) return machineFleet(state, row.machine);
  return contextMachine ? machineFleet(state, contextMachine) : DEFAULT_FLEET;
}

/** Ask for a machine's address, dial it, and put it in `fleet`. */
export function askMachine(app: AppCtx, fleet: string) {
  const { openInput, store } = app;
  return openInput(`Machine URL${isDefaultFleet(fleet) ? "" : ` for ${fleet}`}`, (v) => {
  store.setOverlay(null);
  const [url, token] = v.trim().split(/\s+/);
  if (!url) return;
  let host: string;
  try { host = new URL(url).hostname; } catch { store.notify(`${url} is not a ws:// URL`, "error"); return; }
  store.addMachine({ name: host, url, token }, true, fleet);
}, "ws://", "ws://host.tailnet.ts.net:3790 [token]");
}

/**
 * Which fleet to act in, when the reader has more than one and the act is
 * not already on a fleet's row. With one fleet there is nothing to ask, so
 * nothing is asked.
 */
export function pickFleet(app: AppCtx, title: string, then: (fleet: string) => void, offerNew = false, current?: string) {
  const { openPick, state, store } = app;
  const fleets = store.fleets();
  if (fleets.length <= 1 && !offerNew) return then(fleets[0] ?? DEFAULT_FLEET);
  const rows: PickOption[] = fleets.map((f) => {
    const n = fleetMachines(state, f).length;
    return { id: `f:${f}`, label: f, hint: current && fleetKey(f) === fleetKey(current) ? "current" : `${n} machine${n === 1 ? "" : "s"}` };
  });
  // A name no fleet can take, so a fleet called `new` is still pickable.
  if (offerNew) rows.push({ id: "\0new", label: "New fleet…", hint: "name it first" });
  openPick(title, rows, (id) => {
    store.setOverlay(null);
    if (id === "\0new") return newFleet(app, then);
    then(id.slice(2));
  });
}

/** A fleet the reader names, and then whatever asked for it. */
export function newFleet(app: AppCtx, then: (fleet: string) => void) {
  const { openInput, store } = app;
  return openInput("New fleet", (v) => {
  const name = v.trim();
  const bad = fleetNameError(name);
  if (bad) { store.notify(bad, "error"); return; }
  store.setOverlay(null);
  then(name);
}, "", "work, personal, …");
}

/**
 * A fleet's own panel, from the command palette: what a fleet is for is the
 * machines in it and the work on them, so the panel adds one of each. A
 * fleet is not a thing covey stores — it is the name its machines answer
 * with — so there is nothing here to delete: move the last machine out and
 * the fleet goes with it.
 */
export function fleetPanel(app: AppCtx, fleet: string) {
  const { openPick, state, store } = app;
  const keys = fleetMachines(state, fleet);
  const open = store.isExpanded(fleetRowKey(fleet), true);
  const opts: PickOption[] = [
    { id: "fold", label: open ? "Fold this fleet" : "Unfold this fleet", hint: "← and →" },
    { id: "machine", label: "Add a machine — ws://host:port", hint: "its tailnet address" },
    { id: "project", label: "Add a project — a repository, cloned here", hint: `${keys.length} machine${keys.length === 1 ? "" : "s"}` },
    ...(isDefaultFleet(fleet) ? [] : [{ id: "rename", label: "Rename this fleet", hint: "every machine in it" }]),
  ];
  openPick(`${fleet} — ${keys.length} machine${keys.length === 1 ? "" : "s"}`, opts, (id) => {
    store.setOverlay(null);
    switch (id) {
      case "fold": return store.toggleExpanded(fleetRowKey(fleet), true);
      case "machine": return askMachine(app, fleet);
      case "project": return addProject(app, fleet);
      case "rename": return renameFleet(app, fleet);
    }
  });
}

/**
 * Rename a fleet: write the new name on every machine in it.
 *
 * The machines are the only record of a fleet, so a machine that is away
 * keeps the old name and splits the fleet in two until it is renamed as
 * well. The notice says which, rather than letting the reader find the
 * second row themselves.
 */
export function renameFleet(app: AppCtx, fleet: string) {
  const { openInput, state, store } = app;
  return openInput(`Rename ${fleet}`, (v) => {
  const name = v.trim();
  const bad = fleetNameError(name);
  if (bad) { store.notify(bad, "error"); return; }
  store.setOverlay(null);
  const keys = fleetMachines(state, fleet);
  const here = keys.filter((k) => state.machines.get(k)?.conn === "connected");
  const away = keys.length - here.length;
  void Promise.all(here.map((k) => store.setMachineFleet(k, name, true))).then(() => {
    store.notify(away
      ? `${fleet} is now ${name}; ${away} machine${away === 1 ? " is" : "s are"} away and still in ${fleet}`
      : `${fleet} is now ${name}`, away ? "warning" : "success");
  });
}, fleet, "work, personal, …");
}
