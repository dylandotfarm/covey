/**
 * Panels (#249): state that an extension shows, in one fixed shape.
 *
 * A panel is a source that prints state and not events. The command prints
 * rows, covey checks them against this shape, and each client paints the
 * shape with its own primitives. No code of an extension runs in a client.
 */
import type { EventLink } from "./events.js";
import type { ExtensionScope } from "./index.js";

/** Where a panel goes. The list is short on purpose: a place is a place in every client. */
export const PANEL_PLACES = ["sidebar", "summary"] as const;
export type PanelPlace = (typeof PANEL_PLACES)[number];

/** The state a status dot shows. */
export const PANEL_TONES = ["ok", "warn", "error", "idle"] as const;
export type PanelTone = (typeof PANEL_TONES)[number];

/** One row of a panel. `link` is one shape in a row and in an event. */
export type PanelRow =
  | { kind: "text"; label?: string; text: string; link?: EventLink }
  | { kind: "meter"; label?: string; value: number; max: number; text?: string }
  | { kind: "status"; label?: string; text: string; tone: PanelTone }
  | { kind: "link"; link: EventLink };

/** What a panel command prints. */
export interface PanelAnswer { title?: string; rows: PanelRow[] }

/**
 *  - `ok`: the last run printed rows that passed the schema.
 *  - `failed`: the last run did not, and `reason` says why. `rows` holds the last good answer, if there was one.
 *  - `waiting`: it runs here and has not run yet.
 *  - `elsewhere`: the owner is another machine, and this one does not run it.
 *  - `stopped`: it runs here, but the extension is not approved, and `reason` says why.
 */
export type PanelState = "ok" | "failed" | "waiting" | "elsewhere" | "stopped";

/** One panel as one machine knows it. A client paints this and nothing else. */
export interface PanelView {
  extension: string;
  id: string;
  place: PanelPlace;
  title: string;
  scope: ExtensionScope;
  /** The fleet of the machine that sends this view, or null for the default one. */
  fleet: string | null;
  /** `MachineInfo.machineId` of the owner, and its name: "runs on <machine>". */
  owner: { id: string; name: string };
  runsHere: boolean;
  state: PanelState;
  reason?: string;
  /** The last good answer. Empty while there is none. */
  rows: PanelRow[];
  /** When that answer was made. */
  at?: string;
  /** When the last attempt ran, good or bad. */
  lastRunAt?: string;
  every: string;
}
