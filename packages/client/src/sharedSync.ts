/**
 * The sync of one shared folder between two machines.
 *
 * `planShared` is pure and is the whole rule. Each side lists its files with
 * their hashes, and each side also holds what the two agreed on after their
 * last sync. That record tells an edit from an old copy, and a deleted file
 * from a file that one side never had.
 *
 * **A record counts only when both sides hold the same one.** A machine that
 * was installed again has none, and its empty folder must not delete the files
 * of the other. When a record does not count, covey copies and never deletes.
 *
 * When both sides changed one file, both versions stay on both machines. The
 * machine that runs the sync keeps the name, and the other version gets a name
 * that says where it came from. When one side changed a file and the other
 * deleted it, the changed file stays.
 */
import type { SharedManifest, SharedRef } from "@covey/protocol";

export type SharedStep =
  /** Copy to the other machine. */
  | { kind: "send"; path: string; expect: string | null }
  /** Copy from the other machine. */
  | { kind: "take"; path: string; expect: string | null }
  | { kind: "deleteThere"; path: string; expect: string }
  | { kind: "deleteHere"; path: string; expect: string }
  /** Both changed: their version is also kept, on both machines, as `copy`. */
  | { kind: "conflict"; path: string; here: string; there: string; copy: string };

/** True when `path` is one of `skipped`, or is inside a skipped directory. */
function isSkipped(path: string, skipped: { path: string }[]): boolean {
  return skipped.some((s) => path === s.path || path.startsWith(`${s.path}/`));
}

/** `notes.md` from `box` becomes `notes.from-box.md`, or the first such name that is free. */
export function conflictName(path: string, machine: string, taken: (p: string) => boolean): string {
  const slash = path.lastIndexOf("/") + 1;
  const name = path.slice(slash);
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const from = machine.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "peer";
  for (let n = 1; ; n++) {
    const p = `${path.slice(0, slash)}${stem}.from-${from}${n > 1 ? `-${n}` : ""}${ext}`;
    if (!taken(p)) return p;
  }
}

/** What a sync must do, and the files that need nothing. `machine` is the name of the other side. */
export function planShared(here: SharedManifest, there: SharedManifest, machine: string): { steps: SharedStep[]; same: Record<string, string>; before: Record<string, string> } {
  const a = new Map(here.files.map((f) => [f.path, f.hash]));
  const b = new Map(there.files.map((f) => [f.path, f.hash]));
  const steps: SharedStep[] = [];
  const same: Record<string, string> = {};
  const before: Record<string, string> = {};
  const taken = new Set([...a.keys(), ...b.keys(), ...here.skipped.map((s) => s.path), ...there.skipped.map((s) => s.path)]);
  for (const path of new Set([...a.keys(), ...b.keys(), ...Object.keys(here.agreed)])) {
    const base = Object.hasOwn(here.agreed, path) && Object.hasOwn(there.agreed, path) && here.agreed[path] === there.agreed[path] ? here.agreed[path]! : null;
    if (base) before[path] = base;
    // A file that one side cannot carry is there, and it is not a deleted file.
    if (isSkipped(path, here.skipped) || isSkipped(path, there.skipped)) continue;
    const x = a.get(path) ?? null;
    const y = b.get(path) ?? null;
    if (x === y) { if (x) same[path] = x; else delete before[path]; continue; }
    if (y === null) steps.push(x === base ? { kind: "deleteHere", path, expect: x! } : { kind: "send", path, expect: null });
    else if (x === null) steps.push(y === base ? { kind: "deleteThere", path, expect: y } : { kind: "take", path, expect: null });
    else if (y === base) steps.push({ kind: "send", path, expect: y });
    else if (x === base) steps.push({ kind: "take", path, expect: x });
    else {
      const copy = conflictName(path, machine, (p) => taken.has(p));
      taken.add(copy);
      steps.push({ kind: "conflict", path, here: x, there: y, copy });
    }
  }
  return { steps, same, before };
}

/** One end of a sync: how to call that machine, who it is, and which folder of it. */
export interface SharedEnd {
  call: (method: string, params: unknown) => Promise<unknown>;
  machineId: string;
  name: string;
  ref: SharedRef;
}

export interface SharedResult {
  sent: string[];
  taken: string[];
  deletedHere: string[];
  deletedThere: string[];
  conflicts: { path: string; copy: string }[];
  /** A file that did not go, and why. The next sync tries it again. */
  failed: { path: string; why: string }[];
  skipped: { path: string; why: string }[];
  /** Why a machine did not record this sync. The files went, and the next sync compares them again. */
  unrecorded?: string;
}

/** Bring one shared folder of two machines together. A file that fails does not stop the others. */
export async function syncShared(here: SharedEnd, there: SharedEnd): Promise<SharedResult> {
  const [a, b] = await Promise.all([
    here.call("shared.manifest", { ...here.ref, peer: there.machineId }) as Promise<SharedManifest>,
    there.call("shared.manifest", { ...there.ref, peer: here.machineId }) as Promise<SharedManifest>,
  ]);
  const { steps, same, before } = planShared(a, b, there.name);
  const out: SharedResult = {
    sent: [], taken: [], deletedHere: [], deletedThere: [], conflicts: [], failed: [],
    skipped: [...a.skipped.map((s) => ({ ...s, path: `${s.path} on ${here.name}` })), ...b.skipped.map((s) => ({ ...s, path: `${s.path} on ${there.name}` }))],
  };
  // A path that no step finished keeps its last record, so the next sync
  // still knows what the two sides started from.
  const agreed: Record<string, string> = { ...before, ...same };
  for (const s of steps) {
    try {
      await runStep(s, here, there, agreed, out);
    } catch (e) {
      out.failed.push({ path: s.path, why: e instanceof Error ? e.message : String(e) });
    }
  }
  // A record that only one side keeps does not count, so a refusal here is
  // safe. It must not hide what the sync already did.
  const kept = await Promise.allSettled([
    here.call("shared.agree", { ...here.ref, peer: there.machineId, agreed, state: a.state }),
    there.call("shared.agree", { ...there.ref, peer: here.machineId, agreed, state: b.state }),
  ]);
  for (const k of kept) if (k.status === "rejected") out.unrecorded = k.reason instanceof Error ? k.reason.message : String(k.reason);
  return out;
}

async function runStep(s: SharedStep, here: SharedEnd, there: SharedEnd, agreed: Record<string, string>, out: SharedResult): Promise<void> {
  switch (s.kind) {
    case "send":
      agreed[s.path] = await copy(here, s.path, there, s.path, s.expect);
      out.sent.push(s.path);
      return;
    case "take":
      agreed[s.path] = await copy(there, s.path, here, s.path, s.expect);
      out.taken.push(s.path);
      return;
    case "deleteHere":
    case "deleteThere": {
      const end = s.kind === "deleteHere" ? here : there;
      await end.call("shared.write", { ...end.ref, path: s.path, bytes: null, expect: s.expect });
      delete agreed[s.path];
      (s.kind === "deleteHere" ? out.deletedHere : out.deletedThere).push(s.path);
      return;
    }
    case "conflict": {
      // Their version is safe on both machines before ours takes its name.
      await copy(there, s.path, here, s.copy, null);
      agreed[s.copy] = await copy(there, s.path, there, s.copy, null);
      agreed[s.path] = await copy(here, s.path, there, s.path, s.there);
      out.conflicts.push({ path: s.path, copy: s.copy });
    }
  }
}

/** Copy one file between two ends, and answer the hash of what went. */
async function copy(from: SharedEnd, path: string, to: SharedEnd, as: string, expect: string | null): Promise<string> {
  const f = (await from.call("shared.read", { ...from.ref, path })) as { bytes: string; hash: string; executable: boolean };
  await to.call("shared.write", { ...to.ref, path: as, bytes: f.bytes, executable: f.executable, expect });
  return f.hash;
}
