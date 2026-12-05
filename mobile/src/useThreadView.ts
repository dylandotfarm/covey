/**
 * The open conversation and the reference forms it reads (#277).
 *
 * The forms are their own memo, keyed on what they are made of: the machine's
 * extensions, its fleet and the thread's project pool. `ctx` in the thread
 * screen is compared by reference, so the array has to hold still until one of
 * those changes, and has to change when one does — a machine's extensions
 * arrive after the screen opens, and a reader approves one while it is open.
 */
import { useMemo } from "react";
import { fleetOf, projectPool, referenceForms } from "@covey/client";
import type { ReferenceForm } from "@covey/protocol";
import type { State, View } from "@covey/web";

export function useThreadView(s: State, machine: string, threadId: string): { view: View | null; references: ReferenceForm[] } {
  const view = s.view?.machine === machine && s.view.threadId === threadId ? s.view : null;
  const slot = s.machines.get(machine);
  const extensions = slot?.info?.extensions;
  const fleet = fleetOf(slot?.info?.settings?.fleet, slot?.fleet);
  const project = view?.thread ? slot?.projects.get(view.thread.projectId) : undefined;
  const pool = project ? projectPool(project) : null;
  const references = useMemo(() => referenceForms(extensions, { fleet, pool }), [extensions, fleet, pool]);
  return { view, references };
}
