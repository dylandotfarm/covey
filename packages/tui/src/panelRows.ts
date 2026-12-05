/**
 * Panels in the terminal (#249): the rows, decided before they are painted.
 *
 * `@covey/client` says what a panel is (`panelBoxes`); this says how many rows
 * of a 120×45 screen it may take, and which of them. The sidebar lays its list
 * out below the panel, and the mouse hit test starts below it, so the count
 * here is the one number both read (`panelHeight`) — the sidebar's rule: the
 * painted lines and the hit test are one array.
 *
 * Pure, so node tests it with no terminal.
 */
import type { MachineState } from "./store.js";
import { panelBoxes, type MachinePanels, type PanelBox, type PanelLine } from "@covey/client";
import type { PanelPlace } from "@covey/protocol";

/** One painted row. Colour is chosen by the painter from the tone, never here: the palette is `T`. */
export type PanelCell =
  | { kind: "title"; text: string; tone: PanelBox["tone"] }
  | { kind: "line"; line: PanelLine }
  | { kind: "notice"; text: string; tone: PanelBox["tone"] }
  | { kind: "more"; text: string }
  | { kind: "rule" };

/** The panels as a client holds them, one entry for each machine. */
export function machinePanels(machines: Map<string, MachineState>, order: string[]): MachinePanels[] {
  return order.flatMap((k) => {
    const m = machines.get(k);
    if (!m) return [];
    return [{ machineId: m.info?.machineId ?? m.saved.machineId ?? k, name: m.info?.name ?? m.saved.name, fleet: m.info?.settings?.fleet ?? m.saved.fleet ?? null, away: m.conn !== "connected", panels: m.panels ?? [] }];
  });
}

/**
 * The rows of the boxes of a place, at most `max` of them with the closing
 * rule. A box that does not fit loses its last lines and says how many. A
 * notice is never the line that goes: a failure is what the panel is for.
 */
export function panelCells(boxes: PanelBox[], max: number): PanelCell[] {
  if (boxes.length === 0 || max < 3) return [];
  const out: PanelCell[] = [];
  let room = max - 1; // the rule
  for (const [i, b] of boxes.entries()) {
    const need = (n: number) => room >= n;
    if (!need(1)) { out.push({ kind: "more", text: `+${boxes.length - i} more panel${boxes.length - i === 1 ? "" : "s"}` }); break; }
    out.push({ kind: "title", text: b.title, tone: b.tone });
    room--;
    const reserve = b.notice ? 1 : 0;
    const fit = Math.max(0, Math.min(b.lines.length, room - reserve - (b.lines.length > room - reserve ? 1 : 0)));
    for (const line of b.lines.slice(0, fit)) out.push({ kind: "line", line });
    room -= fit;
    if (fit < b.lines.length && room >= 1) { out.push({ kind: "more", text: `+${b.lines.length - fit} more` }); room--; }
    if (b.notice && room >= 1) { out.push({ kind: "notice", text: b.notice, tone: b.tone }); room--; }
  }
  out.push({ kind: "rule" });
  return out;
}

/** The most rows a place's panels may take: a third of the screen, and never more than ten. */
export const panelRoom = (rows: number): number => Math.max(0, Math.min(10, Math.floor(rows / 3)));

/** What the app paints for a place, at this screen height. */
export function panelsFor(machines: Map<string, MachineState>, order: string[], place: PanelPlace, rows: number): PanelCell[] {
  return panelCells(panelBoxes(machinePanels(machines, order), place), panelRoom(rows));
}
