/**
 * Panels (#249): what every client does with a `PanelView`, once.
 *
 * A panel is rows in a fixed shape that covey checked, and each client paints
 * them with its own primitives: Ink, the DOM, React Native. What is not a
 * primitive is decided here and never again: which machine's answer a panel
 * shows, what a failure says, how a meter reads as a fraction, and the one
 * line of plain text each row comes to. A test that holds the three clients to
 * the same rows holds them to `panelPlain`.
 *
 * Pure, and it imports no node module, so the page and the phone take it.
 */
import type { EventLink, PanelPlace, PanelRow, PanelState, PanelTone, PanelView } from "@covey/protocol";
import { fleetKey } from "./fleets.js";

/** One row, ready to paint. `text` is what a reader reads whatever the client draws beside it. */
export interface PanelLine {
  kind: PanelRow["kind"];
  label?: string;
  text: string;
  /** A meter's fill, from 0 to 1. */
  fraction?: number;
  /** A status dot's colour. */
  tone?: PanelTone;
  link?: EventLink;
}

/** One panel, ready to paint. */
export interface PanelBox {
  /** Never shared by two boxes: the fleet, the extension and the panel. */
  key: string;
  extension: string;
  id: string;
  place: PanelPlace;
  title: string;
  lines: PanelLine[];
  /** The one sentence that says why the rows are not here, or not the newest: a failure, a machine away, "runs on box". A client paints it in the panel, never beside it. */
  notice?: string;
  /** `error` for a failure or a stop, `idle` for a panel that runs elsewhere or has not run, `ok` otherwise. */
  tone: "ok" | "idle" | "error";
  state: PanelState;
}

/** What one machine told a client. `away` is true when no connection to it is open. */
export interface MachinePanels {
  machineId: string;
  name: string;
  fleet: string | null;
  away: boolean;
  panels: PanelView[];
}

/** How a notice ends when the owner of a panel is not connected. */
export const PANEL_AWAY = "which is away";

/** `45/100` or `45%`, for a meter that has no text of its own. */
const meterText = (value: number, max: number) => `${Math.round((value / max) * 100)}%`;

/** One row as a line. */
export function panelLine(row: PanelRow): PanelLine {
  switch (row.kind) {
    case "text": return { kind: "text", ...(row.label ? { label: row.label } : {}), text: row.text, ...(row.link ? { link: row.link } : {}) };
    case "status": return { kind: "status", ...(row.label ? { label: row.label } : {}), text: row.text, tone: row.tone };
    case "meter": return { kind: "meter", ...(row.label ? { label: row.label } : {}), text: row.text ?? meterText(row.value, row.max), fraction: Math.max(0, Math.min(1, row.value / row.max)) };
    case "link": return { kind: "link", text: row.link.label, link: row.link };
  }
}

/** The text of a line, the same on every client: `files: 3`. */
export function panelPlain(line: PanelLine): string {
  return line.label ? `${line.label}: ${line.text}` : line.text;
}

/** What a failed, stopped or waiting panel says about itself. */
function noticeOf(v: PanelView, ownerAway: boolean): string | undefined {
  if (v.state === "elsewhere") return `runs on ${v.owner.name}${ownerAway ? `, ${PANEL_AWAY}` : ""}`;
  if (v.state === "failed") return v.reason ?? "its last run failed";
  if (v.state === "stopped") return v.reason ?? "it does not run";
  if (v.state === "waiting") return "waiting for its first run";
  return undefined;
}

/**
 * The panels to paint for a place. A panel of a fleet runs on one machine, the
 * owner, and every machine of the scope holds a record of it. The box shows the
 * owner's answer. When the owner is not connected the box says so, and does
 * not show an empty panel: "runs on box, which is away".
 */
export function panelBoxes(machines: MachinePanels[], place?: PanelPlace): PanelBox[] {
  const groups = new Map<string, { view: PanelView; from: MachinePanels }[]>();
  for (const m of machines) {
    for (const v of m.panels) {
      if (place && v.place !== place) continue;
      const key = `${fleetKey(m.fleet ?? "")}/${v.extension}/${v.id}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push({ view: v, from: m });
    }
  }
  const boxes: PanelBox[] = [];
  for (const [key, held] of groups) {
    const own = held.find((h) => h.view.runsHere && !h.from.away);
    const chosen = own ?? held.find((h) => !h.from.away) ?? held[0]!;
    const v = chosen.view;
    const owner = machines.find((m) => m.machineId === v.owner.id);
    const away = !own && (!owner || owner.away);
    const state: PanelState = own ? v.state : "elsewhere";
    const view = own ? v : { ...v, rows: [], state };
    const notice = noticeOf(view, away);
    boxes.push({
      key, extension: v.extension, id: v.id, place: v.place, title: v.title, lines: view.rows.map(panelLine), ...(notice ? { notice } : {}), state,
      tone: state === "failed" || state === "stopped" ? "error" : state === "elsewhere" || state === "waiting" ? "idle" : "ok",
    });
  }
  return boxes.sort((a, b) => a.extension.localeCompare(b.extension) || a.id.localeCompare(b.id));
}
