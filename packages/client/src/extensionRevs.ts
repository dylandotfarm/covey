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
  /** `MachineInfo.machineId`, which an owner is named by. */
  id?: string;
  /** What the reader calls it. */
  name?: string;
  /** True when no connection to it is open now. */
  away?: boolean;
}

const scopeKey = (s: ExtensionScope) => (s.kind === "covey" ? "covey" : s.kind === "fleet" ? `fleet:${s.fleet}` : `project:${s.pool}`);

/**
 * The notes for one machine, given every machine of its fleet. "rules at rev
 * 3, the fleet is at rev 5" for a machine behind; "waiting for approval on
 * <machine>" for a machine that holds the newest files but has not approved
 * them while another has; "<name> is switched off on <machine>" for one a
 * person disabled, which keeps its approval and runs nothing. A machine that holds the newest rev is silent.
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
    if (e.state === "disabled") { notes.push(`${e.name} is switched off on ${machine}`); continue; }
    if (e.state !== "approved" && approvedElsewhere) notes.push(`${e.name} is waiting for approval on ${machine}`);
  }
  notes.push(...sourceNotes(mine, fleet));
  return notes;
}

/**
 * Where the sources of an extension run (#248, step 5). One machine runs each
 * source, the owner, and every other machine says so: "files runs on box". An
 * owner that is away is said so too, because its source does not run until it
 * is back, and a source that stops is a reader's to hear about (#132). Covey
 * never moves the owner itself.
 */
export function sourceNotes(mine: MachineExtensions, fleet: MachineExtensions[]): string[] {
  const notes: string[] = [];
  for (const e of mine.extensions) {
    if (!e.sources?.length || !e.owner || (mine.id && e.owner.id === mine.id)) continue;
    const owner = fleet.find((m) => m.id === e.owner!.id);
    notes.push(!owner || owner.away ? `${e.name} runs on ${e.owner.name}, which is away: its ${e.sources.length === 1 ? "source does" : "sources do"} not run` : `${e.name} runs on ${e.owner.name}`);
  }
  return notes;
}
