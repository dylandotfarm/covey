/**
 * Which machine of a fleet holds an older set of an extension (#248, step 1b).
 *
 * A machine that was away when the reader changed an extension keeps the set
 * it has and runs it: an older set that a person approved, and never a set
 * that nobody approved. Nothing sends it the newer one by itself, so the
 * reader has to be told. The words are here, in one place, so the terminal,
 * the page and `covey admin extensions` say the same thing.
 */
import type { ExtensionScope, ExtensionSummary } from "@covey/protocol";

/** One machine and what it holds. */
export interface MachineExtensions {
  machine: string;
  extensions: ExtensionSummary[];
}

const scopeKey = (s: ExtensionScope) => (s.kind === "covey" ? "covey" : s.kind === "fleet" ? `fleet:${s.fleet}` : `project:${s.pool}`);

/**
 * The notes for one machine, given every machine of its fleet. "rules at rev
 * 3, the fleet is at rev 5" for a machine behind; "waiting for approval on
 * <machine>" for a machine that holds the newest files but has not approved
 * them while another has. A machine that holds the newest rev is silent.
 */
export function extensionNotes(machine: string, fleet: MachineExtensions[]): string[] {
  const mine = fleet.find((m) => m.machine === machine);
  if (!mine) return [];
  const notes: string[] = [];
  for (const e of mine.extensions) {
    const same = fleet.flatMap((m) => m.extensions.filter((x) => x.name === e.name && scopeKey(x.scope) === scopeKey(e.scope)));
    const newest = Math.max(...same.map((x) => x.rev));
    if (e.rev < newest) { notes.push(`${e.name} at rev ${e.rev}, the fleet is at rev ${newest}`); continue; }
    const approvedElsewhere = fleet.some((m) => m.machine !== machine && m.extensions.some((x) => x.name === e.name && x.hash === e.hash && x.state === "approved"));
    if (e.state !== "approved" && approvedElsewhere) notes.push(`${e.name} is waiting for approval on ${machine}`);
  }
  return notes;
}
