/**
 * Where the panels of a place go: the top of the list (#249).
 *
 * This file is what the list imports, so it must be safe to load: it imports
 * React Native and the pure helpers and nothing new. The painter is loaded
 * when a panel is first shown (`panelLoader`), and each panel sits in its own
 * boundary (`PanelBoxView`), so a panel that cannot be loaded or painted says
 * so in its own place and never reaches the list or the rest of the app.
 */
import { store } from "./store";
import { boxesFor, type PanelMachine } from "./panels";
import { PanelBoxView, PanelFault } from "./PanelBoxView";

export { PanelBoxView, PanelFault, PanelGuard } from "./PanelBoxView";

/** The machines as `panels.ts` reads them. */
function machinesOf(): PanelMachine[] {
  return [...store.state.machines.values()].map((m) => ({
    key: m.key, name: m.name, ...(m.info?.machineId ? { machineId: m.info.machineId } : {}),
    fleet: m.info?.settings.fleet ?? m.fleet ?? null, connected: m.conn === "connected",
  }));
}

/** Every panel of a place, or nothing. Reads the store, so the caller has called `useStore()`. */
export function PanelSlot({ place = "sidebar" }: { place?: "sidebar" | "summary" }) {
  const { boxes, error } = boxesFor(machinesOf(), store.panels, place);
  return (
    <>
      {error ? <PanelFault text={error} /> : null}
      {boxes.map((b) => <PanelBoxView key={b.key} box={b} />)}
    </>
  );
}
