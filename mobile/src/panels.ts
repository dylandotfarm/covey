/**
 * Panels on the phone (#249): the state, and nothing that paints.
 *
 * A machine sends every panel it holds whole (`panel.updated`), at connect and
 * at each change, so the phone keeps the last list of each machine and
 * replaces it. The rules of which machine's answer a panel shows, what a
 * failure says and how a row reads are `panelBoxes` in `@covey/client`, which
 * the terminal and the page use as well: written once.
 *
 * Pure, and it reads no global at load: node tests it, and a bundle that
 * throws while it loads is a gray screen (#253).
 */
import { panelBoxes, type MachinePanels, type PanelBox } from "@covey/client";
import type { PanelPlace, PanelView } from "@covey/protocol";

/** The last list of panels each machine sent, by the machine's key. */
export type PanelMap = Map<string, PanelView[]>;

/** A machine as the phone holds it, as far as panels read it. */
export interface PanelMachine {
  key: string;
  name: string;
  /** `MachineInfo.machineId`, which a panel's owner is named by. Absent until the machine has answered once. */
  machineId?: string;
  fleet: string | null;
  connected: boolean;
}

/** Take a machine's list in. The list is whole, so a panel that went away is a list without it. Returns whether anything changed. */
export function applyPanels(map: PanelMap, key: string, panels: PanelView[]): boolean {
  const was = map.get(key);
  if (was && JSON.stringify(was) === JSON.stringify(panels)) return false;
  if (panels.length === 0) return map.delete(key);
  map.set(key, panels);
  return true;
}

/** What `panelBoxes` reads: each machine with the panels it last sent. A machine with no connection is away. */
export function machinePanels(machines: PanelMachine[], map: PanelMap): MachinePanels[] {
  return machines.map((m) => ({ machineId: m.machineId ?? m.key, name: m.name, fleet: m.fleet, away: !m.connected, panels: map.get(m.key) ?? [] }));
}

/** The boxes to paint at one place. Never throws: a list that cannot be made is a list with nothing in it, and the reason is a value. */
export function boxesFor(machines: PanelMachine[], map: PanelMap, place: PanelPlace): { boxes: PanelBox[]; error?: string } {
  try {
    // The phone has no summary pane, so that place paints in the list too (docs/MOBILE.md).
    return { boxes: panelBoxes(machinePanels(machines, map)).filter((b) => b.place === place || place === "sidebar") };
  } catch (e) {
    return { boxes: [], error: `the panels could not be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}
