/**
 * `covey admin extension …` (#248, step 1a): the extensions of *this* machine.
 *
 * An extension is a directory of plain files at
 * `<COVEY_HOME>/extensions/<name>/`. The agent of the covey chat writes the
 * files with its own tools. These verbs do the three things it cannot do by
 * writing a file: give the directory a scope, ask the reader to approve what
 * is in it, and take it away.
 *
 *   covey admin extension list
 *   covey admin extension save <name> --covey | --fleet <name> | --project <P> [--rev N]
 *   covey admin extension approve <name>
 *   covey admin extension remove <name>
 *
 * Every write is a compare-and-set on the `rev`: `save` and `remove` send the
 * rev they read, or the one named by `--rev`, and a machine at another rev
 * refuses by name. `approve` sends the rev and the hash it read, and the
 * daemon hashes its own files again before it records anything. The reader is
 * asked by the daemon, in the chat's conversation.
 *
 * The fleet route (step 1b) is three more verbs with `--on <machine>[,…]`:
 *
 *   covey admin extension put <name> --on M [--from S]
 *   covey admin extension sync <name> --on M [--from S]
 *   covey admin extension approve <name> --on M
 *   covey admin extensions
 *
 * `put` copies the files, the scope and the rev of the source (this machine,
 * or `--from`) and approves nothing. `approve --on` asks the reader once, here,
 * and sends the hash to each machine: a daemon records it only when the hash
 * of its own files is equal, so a machine with other files refuses and is
 * named. `sync` is `put` and then the approval of the hash the reader already
 * approved on the source, and it asks nothing new. `extensions` lists every
 * machine of the fleet and says which one is behind.
 */
import { extensionNotes, projectPool } from "@covey/client";
import type { ExtensionBundle, ExtensionInfo, ExtensionScope, ExtensionSummary, MachineInfo, Project } from "@covey/protocol";
import type { LoopOutcome, Rpc } from "./loop.js";

/** A machine of the fleet, dialled. `admin.ts` makes these. */
export interface FleetMachine { name: string; rpc: Rpc; info?: MachineInfo }

/** What `runExtension` needs of the fleet, so this file never imports `admin.ts`. */
export interface ExtensionFleet {
  /** This machine's own name. */
  here: string;
  /** The machines `--on` or `--from` name. A name that did not answer comes back in `errors`, by name. */
  reach(names: string[]): Promise<{ reached: FleetMachine[]; errors: string[] }>;
  /** Every machine of the fleet that answers, and the ones that did not. */
  all(): Promise<{ reached: FleetMachine[]; missed: { name: string; why: string }[] }>;
}

/** The scope as the agent typed it. A project is resolved against this machine's projects. */
export type ExtensionScopeArg = { kind: "covey" } | { kind: "fleet"; fleet: string } | { kind: "project"; project: string };

export type ExtensionVerb =
  | { kind: "extension"; action: "list" }
  | { kind: "extension"; action: "fleet" }
  | { kind: "extension"; action: "save"; name: string; scope: ExtensionScopeArg; rev?: number }
  | { kind: "extension"; action: "approve" | "remove" | "put" | "sync"; name: string; from?: string };

export const EXTENSION_USAGE = `  covey admin extension list
                             the extensions on this machine, with each one's scope, rev and state
  covey admin extension save <name> --covey | --fleet <name> | --project <P> [--rev N]
                             record the directory <COVEY_HOME>/extensions/<name>/ at a scope.
                             It writes from the rev it read, or from --rev, and a machine at
                             another rev refuses. A change of files or scope needs approval again.
  covey admin extension approve <name>
                             asks the reader first; a changed file suspends the extension
  covey admin extension approve <name> --on <machine>[,<machine>…]
                             asks the reader once, here, and sends the hash to each machine.
                             A machine whose files hash differently refuses, and is named.
  covey admin extension put <name> --on <machine>[,…] [--from <machine>]
                             copy the files, scope and rev of this machine (or --from) to each
                             machine. It approves nothing there.
  covey admin extension sync <name> --on <machine>[,…] [--from <machine>]
                             put the approved set, and approve its hash there. It asks nothing
                             new: the reader approved that hash already.
  covey admin extensions     every machine of the fleet, with the rev of each extension and a
                             note on a machine that is behind
  covey admin extension remove <name>
                             asks the reader first, and takes the directory away`;

/** Read the words after `extension`. An error is a sentence for the shell. */
export function parseExtension(
  action: string | undefined, name: string | undefined, flags: Map<string, string | true>,
): { request: ExtensionVerb } | { error: string } {
  if (action === "list" && name === undefined) return { request: { kind: "extension", action: "list" } };
  const verbs = ["save", "approve", "remove", "put", "sync"];
  if (action === undefined || !verbs.includes(action)) return { error: "covey admin extension takes list, save, approve, remove, put or sync" };
  if (!name) return { error: `covey admin extension ${action} needs the name of an extension` };
  const from = flags.get("--from");
  if (from !== undefined && (action !== "put" && action !== "sync" || typeof from !== "string")) return { error: "--from <machine> belongs to extension put and extension sync" };
  if (action === "put" || action === "sync") return { request: { kind: "extension", action, name, ...(typeof from === "string" ? { from } : {}) } };
  if (action !== "save") return { request: { kind: "extension", action: action as "approve" | "remove", name } };
  const scope = scopeArg(flags);
  if ("error" in scope) return scope;
  const rev = flags.get("--rev");
  if (rev !== undefined && (typeof rev !== "string" || !/^\d+$/.test(rev))) return { error: "--rev takes a whole number" };
  return { request: { kind: "extension", action, name, scope, ...(typeof rev === "string" ? { rev: Number(rev) } : {}) } };
}

function scopeArg(flags: Map<string, string | true>): ExtensionScopeArg | { error: string } {
  const fleet = flags.get("--fleet");
  const project = flags.get("--project");
  const given = [flags.has("--covey"), fleet !== undefined, project !== undefined].filter(Boolean).length;
  if (given !== 1) return { error: "extension save needs exactly one scope: --covey, --fleet <name> or --project <project>" };
  if (flags.has("--covey")) return { kind: "covey" };
  if (typeof fleet === "string") return { kind: "fleet", fleet };
  return { kind: "project", project: String(project) };
}

/** The scope the daemon takes, with a project resolved to its pool key. */
export function resolveScope(arg: ExtensionScopeArg, projects: Project[]): ExtensionScope | { error: string } {
  if (arg.kind !== "project") return arg;
  const word = arg.project.toLowerCase();
  const hits = projects.filter((p) => p.id.startsWith(arg.project) || p.title.toLowerCase() === word);
  if (hits.length !== 1) return { error: hits.length ? `${arg.project} names more than one project; give more of its id` : `this machine holds no project ${arg.project}` };
  const pool = projectPool(hits[0]!);
  return pool ? { kind: "project", pool } : { error: `${hits[0]!.title} has no pool key, so an extension cannot be scoped to it` };
}

/** One line for each extension: enough for the agent to choose the next verb. */
export function renderExtensions(list: ExtensionInfo[]): string[] {
  if (!list.length) return ["this machine holds no extension"];
  return list.map((e) => {
    const scope = e.scope.kind === "covey" ? "covey" : e.scope.kind === "fleet" ? `fleet ${e.scope.fleet}` : `project ${e.scope.pool}`;
    const skills = e.skills.length ? `, skills: ${e.skills.join(" ")}` : "";
    return `  ${e.name}  ${scope}  rev ${e.rev}  ${e.state}${e.reason ? ` (${e.reason})` : ""}${skills}`;
  });
}

/** The machines a `--on` names, split on commas, each once. */
export function onNames(on: string | undefined): string[] {
  return [...new Set((on ?? "").split(",").map((n) => n.trim()).filter(Boolean))];
}

/** Run one extension verb against this machine's daemon, and with `--on` against the machines it names. */
export async function runExtension(request: ExtensionVerb, rpc: Rpc, fleet?: ExtensionFleet, on?: string): Promise<LoopOutcome> {
  if (request.action === "fleet") return fleet ? fleetList(rpc, fleet) : { ok: false, lines: ["no fleet to read"] };
  const names = onNames(on);
  if (names.length) {
    if (!fleet) return { ok: false, lines: ["no fleet to reach"] };
    if (request.action === "list") return onList(await fleet.reach(names));
    return onMachines(request, rpc, fleet, names);
  }
  const { extensions } = (await rpc.call("extension.list", {})) as { extensions: ExtensionInfo[] };
  if (request.action === "list") return { ok: true, lines: renderExtensions(extensions) };
  if (request.action === "put" || request.action === "sync") return { ok: false, lines: [`covey admin extension ${request.action} needs --on <machine>: it sends this machine's files to another one`] };
  const held = extensions.find((e) => e.name === request.name);
  if (request.action === "save") return save(request, held, rpc);
  if (!held) return { ok: false, lines: [`this machine holds no extension named ${request.name}; save it first`] };
  if (request.action === "remove") {
    await rpc.call("extension.remove", { name: held.name, rev: held.rev });
    return { ok: true, lines: [`removed ${held.name}`] };
  }
  if (!held.hash) return { ok: false, lines: [`${held.name} cannot be approved: ${held.reason}`] };
  const done = (await rpc.call("extension.approve", { name: held.name, hash: held.hash, rev: held.rev })) as ExtensionInfo;
  return { ok: true, lines: [`approved ${done.name} at rev ${done.rev}${done.state === "approved" ? "" : `, but it is ${done.state}: ${done.reason}`}`] };
}

const summary = (e: ExtensionInfo): ExtensionSummary => ({ name: e.name, scope: e.scope, rev: e.rev, hash: e.hash, state: e.state });

/** `covey admin extensions`: every machine, the revs, and the machines that are behind. */
async function fleetList(here: Rpc, fleet: ExtensionFleet): Promise<LoopOutcome> {
  const { reached, missed } = await fleet.all();
  const rows = [{ name: fleet.here, rpc: here }, ...reached];
  const lists = await Promise.all(rows.map(async (m) => ({ machine: m.name, list: ((await m.rpc.call("extension.list", {})) as { extensions: ExtensionInfo[] }).extensions })));
  const all = lists.map((l) => ({ machine: l.machine, extensions: l.list.map(summary) }));
  const lines: string[] = [];
  for (const l of lists) {
    lines.push(`${l.machine}${l.machine === fleet.here ? " (this machine)" : ""}`);
    lines.push(...renderExtensions(l.list).map((x) => `  ${x}`));
    for (const note of extensionNotes(l.machine, all)) lines.push(`    ${note}`);
  }
  for (const m of missed) lines.push(`${m.name}  did not answer: ${m.why}`);
  return { ok: true, lines };
}

/** What the reader is asked before an approval on other machines: what will be allowed to run, and where. */
export function approvalQuestion(info: ExtensionInfo, machines: string[]): string {
  const where = info.scope.kind === "covey" ? "all of covey" : info.scope.kind === "fleet" ? `the fleet ${info.scope.fleet}` : `the project ${info.scope.pool}`;
  const parts = [
    `Approve the extension ${info.name} for ${where} on ${machines.join(", ")} (hash ${(info.hash ?? "").slice(0, 12)})`,
    info.skills.length ? `it hands these skills to every session in that scope: ${info.skills.join(", ")}` : "it holds no skills",
  ];
  if (info.secrets.length) parts.push(`its commands get the secrets ${info.secrets.join(", ")}, and no session's environment does`);
  if (info.unsupported.length) parts.push(`it declares ${info.unsupported.join(", ")}, which this version of covey does not run`);
  return parts.join("; ");
}

type Reach = Awaited<ReturnType<ExtensionFleet["reach"]>>;

/** `put`, `sync`, `approve` and `list` on the machines `--on` names. */
async function onMachines(request: Exclude<ExtensionVerb, { action: "list" } | { action: "fleet" }>, here: Rpc, fleet: ExtensionFleet, names: string[]): Promise<LoopOutcome> {
  const lower = names.map((n) => n.toLowerCase());
  if (lower.includes(fleet.here.toLowerCase())) return { ok: false, lines: [`${fleet.here} is this machine; --on names the machines the files go to`] };
  const targets = await fleet.reach(names);
  if (request.action === "save" || request.action === "remove") return { ok: false, lines: [`covey admin extension ${request.action} acts on this machine; use put or sync to bring another machine up to date`] };
  const from = "from" in request && request.from ? await fleet.reach([request.from]) : null;
  if (from && !from.reached.length) return { ok: false, lines: from.errors };
  const source = from ? from.reached[0]!.rpc : here;
  const { extensions } = (await source.call("extension.list", {})) as { extensions: ExtensionInfo[] };
  const held = extensions.find((e) => e.name === request.name);
  if (!held) return { ok: false, lines: [`${from?.reached[0]?.name ?? fleet.here} holds no extension named ${request.name}`] };
  if (request.action === "approve") return approveOn(here, held, targets);
  return sendTo(request.action, source, held, targets);
}

async function onList(targets: Reach): Promise<LoopOutcome> {
  const lines = [...targets.errors];
  for (const m of targets.reached) {
    const { extensions } = (await m.rpc.call("extension.list", {})) as { extensions: ExtensionInfo[] };
    lines.push(m.name, ...renderExtensions(extensions).map((x) => `  ${x}`));
  }
  return { ok: !targets.errors.length, lines };
}

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `put` and `sync`: send the files, and for `sync` approve the hash the reader already approved. */
async function sendTo(action: "put" | "sync", source: Rpc, held: ExtensionInfo, targets: Reach): Promise<LoopOutcome> {
  if (action === "sync" && (held.state !== "approved" || !held.approvedHash)) return { ok: false, lines: [`${held.name} is ${held.state} on the source${held.reason ? `: ${held.reason}` : ""}; there is no approved set to send`] };
  const bundle = (await source.call("extension.export", { name: held.name })) as ExtensionBundle;
  if (action === "sync" && bundle.hash !== held.approvedHash) return { ok: false, lines: [`the files of ${held.name} changed while they were read; nothing was sent`] };
  const lines = [...targets.errors];
  let ok = !targets.errors.length;
  for (const m of targets.reached) {
    const r = await sendOne(action, m, bundle);
    lines.push(`${m.name}: ${r.line}`);
    ok &&= r.ok;
  }
  return { ok, lines };
}

/** One machine's answer: the line, and whether the act did what was asked. A suspended extension did not. */
interface Sent { line: string; ok: boolean }

async function sendOne(action: "put" | "sync", m: FleetMachine, bundle: ExtensionBundle): Promise<Sent> {
  try {
    const { extensions } = (await m.rpc.call("extension.list", {})) as { extensions: ExtensionInfo[] };
    const rev = extensions.find((e) => e.name === bundle.name)?.rev ?? null;
    const put = (await m.rpc.call("extension.put", { bundle, rev })) as ExtensionInfo;
    if (action === "put") return { ok: true, line: `put ${put.name} at rev ${put.rev}, ${put.state === "approved" ? "still approved" : `not approved yet: covey admin extension approve ${put.name} --on ${m.name}`}` };
    // The reader approved this hash on the source. The daemon hashes its own
    // files and records it only when they are equal.
    const done = (await m.rpc.call("extension.approve", { name: put.name, hash: bundle.hash, rev: put.rev })) as ExtensionInfo;
    return { ok: done.state === "approved", line: `put ${done.name} at rev ${done.rev}, ${done.state === "approved" ? "approved" : `approved, but ${done.state}: ${done.reason}`}` };
  } catch (e) {
    return { ok: false, line: `refused: ${said(e)}` };
  }
}

/** `approve --on`: one question here, and the hash to each machine that holds those files at that scope. */
async function approveOn(here: Rpc, held: ExtensionInfo, targets: Reach): Promise<LoopOutcome> {
  if (!held.hash) return { ok: false, lines: [`${held.name} cannot be approved: ${held.reason}`] };
  const lines = [...targets.errors];
  let ok = !targets.errors.length;
  const ready: { m: FleetMachine; rev: number }[] = [];
  for (const m of targets.reached) {
    const { extensions } = (await m.rpc.call("extension.list", {})) as { extensions: ExtensionInfo[] };
    const why = refusal(held, extensions.find((e) => e.name === held.name), m.name);
    if (why) { lines.push(`${m.name}: refused: ${why.text}`); ok = false; } else ready.push({ m, rev: extensions.find((e) => e.name === held.name)!.rev });
  }
  if (!ready.length) return { ok, lines };
  await here.call("admin.ask", { summary: approvalQuestion(held, ready.map((r) => r.m.name)), command: { type: "extension.approve", name: held.name, hash: held.hash, rev: held.rev } });
  for (const { m, rev } of ready) {
    try {
      const done = (await m.rpc.call("extension.approve", { name: held.name, hash: held.hash, rev })) as ExtensionInfo;
      lines.push(`${m.name}: approved ${done.name} at rev ${done.rev}${done.state === "approved" ? "" : `, but it is ${done.state}: ${done.reason}`}`);
      ok &&= done.state === "approved";
    } catch (e) {
      lines.push(`${m.name}: refused: ${said(e)}`);
      ok = false;
    }
  }
  return { ok, lines };
}

/**
 * Why a machine cannot take the approval the reader was shown, or null. The
 * hash covers the files and not the scope, and the daemon records the scope
 * it holds, so a machine at another scope would grant what nobody read.
 */
function refusal(held: ExtensionInfo, there: ExtensionInfo | undefined, name: string): { text: string } | null {
  if (!there) return { text: `it holds no ${held.name}; send it with covey admin extension put ${held.name} --on ${name}` };
  if (there.hash !== held.hash) return { text: `its files hash to ${there.hash}, not to ${held.hash}, so nothing is approved there` };
  if (JSON.stringify(there.scope) !== JSON.stringify(held.scope)) return { text: `it holds ${held.name} at another scope than the one the reader would be asked about; send it with covey admin extension put ${held.name} --on ${name}` };
  return null;
}

async function save(request: Extract<ExtensionVerb, { action: "save" }>, held: ExtensionInfo | undefined, rpc: Rpc): Promise<LoopOutcome> {
  const snap = request.scope.kind === "project" ? ((await rpc.call("shell.snapshot", {})) as { projects: Project[] }).projects : [];
  const scope = resolveScope(request.scope, snap);
  if ("error" in scope) return { ok: false, lines: [scope.error] };
  const rev = request.rev ?? held?.rev ?? null;
  const info = (await rpc.call("extension.save", { name: request.name, scope, rev })) as ExtensionInfo;
  const next = info.state === "approved" ? "approved" : `not approved yet: covey admin extension approve ${info.name}`;
  return { ok: true, lines: [`saved ${info.name} at rev ${info.rev}, ${next}`] };
}
