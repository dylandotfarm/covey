/**
 * The one place the app loads the panel painter (#249).
 *
 * A module that throws while it loads takes the whole bundle with it, and the
 * phone shows a gray screen before any code of the app ran (#253). So nothing
 * that runs at start imports `PanelBoxes`. The slot asks for it here, when a
 * panel is first painted, and a failure comes back as a value.
 *
 * The `require` is inside the function on purpose: Metro bundles the module
 * with the rest and runs it only when the function runs.
 */
import type { ComponentType } from "react";
import type { PanelBox } from "@covey/client";

export type PanelModule = { PanelCard: ComponentType<{ box: PanelBox }> };
export type PanelLoad = { ok: true; PanelCard: PanelModule["PanelCard"] } | { ok: false; error: string };

const requirePanels = (): PanelModule => require("./PanelCard") as PanelModule;

/** Load the painter. Never throws; a failure names the error. */
export function loadPanels(load: () => PanelModule = requirePanels): PanelLoad {
  try {
    const m = load();
    if (typeof m?.PanelCard !== "function") return { ok: false, error: "the panel painter has no PanelCard" };
    return { ok: true, PanelCard: m.PanelCard };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** What the box says in place of the panel when it cannot be painted. */
export const unpaintable = (title: string, error: string) => `the panel ${title} could not be painted: ${error}`;
