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
import type { ExtensionBundle, ExtensionInfo, ExtensionOwner, ExtensionScope, ExtensionSummary, MachineInfo, Project } from "@covey/protocol";
import type { LoopOutcome, Rpc } from "./loop.js";

/** A machine of the fleet, dialled. `admin.ts` makes these. */
export interface FleetMachine { name: string; rpc: Rpc; info?: MachineInfo }

/** What `runExtension` needs of the fleet, so this file never imports `admin.ts`. */
export interface ExtensionFleet {
  /** This machine's own name. */
  here: string;
  /** And its id, which an owner of sources is named by. */
  hereId?: string;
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
  | { kind: "extension"; action: "approve" | "remove" | "put" | "sync" | "disable" | "enable"; name: string; from?: string; owner?: string }
  | { kind: "extension"; action: "owner"; name: string; to: string };

export const EXTENSION_USAGE = `  covey admin extension list
                             the extensions on this machine, with each one's scope, rev and state
  covey admin extension save <name> --covey | --fleet <name> | --project <P> [--rev N]
                             record the directory <COVEY_HOME>/extensions/<name>/ at a scope.
                             It writes from the rev it read, or from --rev, and a machine at
                             another rev refuses. A change of files or scope needs approval again.
  covey admin extension approve <name>
                             asks the reader first; a changed file suspends the extension
  covey admin extension disable <name>
                             switch an approved extension off. It runs nothing, and its files,
                             rev and approval are kept. It asks nobody.
  covey admin extension enable <name>
                             switch it on again at the hash the reader approved. It asks the reader
  covey admin extension approve <name> --on <machine>[,<machine>…]
                             asks the reader once, here, and sends the hash to each machine.
                             A machine whose files hash differently refuses, and is named.
  covey admin extension put <name> --on <machine>[,…] [--from <machine>]
                             copy the files, scope and rev of this machine (or --from) to each
                             machine. It approves nothing there.
  covey admin extension sync <name> --on <machine>[,…] [--from <machine>]
                             put the approved set, and approve its hash there. It asks nothing
                             new: the reader approved that hash already.
  covey admin extension put <name> --on <machine> --owner <machine>
                             at install, choose the machine that runs the extension's sources.
                             The default is the machine the files come from.
  covey admin extension owner <name> --to <machine>
                             move the machine that runs the sources. The reader is asked first,
                             and the new owner starts with an empty record: its first run
                             records what it sees and makes no event. Covey never moves it alone
  covey admin extensions     every machine of the fleet, with the rev of each extension and a
                             note on a machine that is behind
  covey admin extension remove <name>
                             asks the reader first, and takes the directory away`;

/** Read the words after `extension`. An error is a sentence for the shell. */
export function parseExtension(
  action: string | undefined, name: string | undefined, flags: Map<string, string | true>,
): { request: ExtensionVerb } | { error: string } {
  if (action === "list" && name === undefined) return { request: { kind: "extension", action: "list" } };
  const verbs = ["save", "approve", "remove", "put", "sync", "owner", "disable", "enable"];
  if (action === undefined || !verbs.includes(action)) return { error: "covey admin extension takes list, save, approve, remove, put, sync, owner, disable or enable" };
  if (!name) return { error: `covey admin extension ${action} needs the name of an extension` };
  const owner = flags.get("--owner");
  if (owner !== undefined && (action !== "put" || typeof owner !== "string")) return { error: "--owner <machine> belongs to extension put: the machine that runs the sources" };
  if (action === "owner") {
    const to = flags.get("--to");
    if (typeof to !== "string" || !to) return { error: "covey admin extension owner needs --to <machine>, the machine that will run the sources" };
    return { request: { kind: "extension", action: "owner", name, to } };
  }
  const from = flags.get("--from");
  if (from !== undefined && (action !== "put" && action !== "sync" || typeof from !== "string")) return { error: "--from <machine> belongs to extension put and extension sync" };
  if (action === "put" || action === "sync") return { request: { kind: "extension", action, name, ...(typeof from === "string" ? { from } : {}), ...(typeof owner === "string" ? { owner } : {}) } };
  if (action !== "save") return { request: { kind: "extension", action: action as "approve" | "remove" | "disable" | "enable", name } };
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
    return [`  ${e.name}  ${scope}  rev ${e.rev}  ${e.state}${e.reason ? ` (${e.reason})` : ""}${skills}`, ...renderSources(e), ...renderPanels(e)].join("\n");
  });
}

/** One line for each source: where it runs and how its last run went, in the words of the row. */
export function renderSources(e: ExtensionInfo): string[] {
  return (e.sources ?? []).map((s) => {
    const last = s.lastRunAt ? `, last run ${s.lastRunAt}${s.lastEvents !== undefined ? ` made ${s.lastEvents} event${s.lastEvents === 1 ? "" : "s"}` : ""}` : "";
    const status = s.state === "elsewhere" || s.state === "stopped" || s.state === "failed" ? `${s.state}: ${s.reason}` : s.state === "waiting" ? "waiting for its run" : "ok";
    return `      source ${s.id} every ${s.every}${s.backfill ? ", backfill" : ""}, runs on ${s.runsOn}: ${status}${last}${s.notice ? `. Last action: ${s.notice}` : ""}`;
  });
}

/** One line for each panel (#249): where it runs, how its last run went, and the reason when it did not go well. */
export function renderPanels(e: ExtensionInfo): string[] {
  return (e.panels ?? []).map((p) => {
    const status = p.state === "ok" ? "ok" : p.state === "waiting" ? "waiting for its run" : `${p.state}: ${p.reason ?? ""}`;
    return `      panel ${p.id} (${p.place}) every ${p.every}, runs on ${p.owner.name}: ${status}${p.at ? `, answer of ${p.at}` : ""}`;
  });
}

/** The machines a `--on` names, split on commas, each once. */
export function onNames(on: string | undefined): string[] {
  return [...new Set((on ?? "").split(",").map((n) => n.trim()).filter(Boolean))];
}

/** Run one extension verb against this machine's daemon, and with `--on` against the machines it names. */
export async function runExtension(request: ExtensionVerb, rpc: Rpc, fleet?: ExtensionFleet, on?: string): Promise<LoopOutcome> {
  if (request.action === "fleet") return fleet ? fleetList(rpc, fleet) : { ok: false, lines: ["no fleet to read"] };
  if (request.action === "owner") return fleet ? setOwner(request, rpc, fleet) : { ok: false, lines: ["no fleet to reach"] };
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
  if (request.action === "disable" || request.action === "enable") {
    const done = (await rpc.call(`extension.${request.action}`, { name: held.name })) as ExtensionInfo;
    return { ok: true, lines: [`${done.name} is ${done.state}${done.reason && done.state !== "approved" ? ` (${done.reason})` : ""}`] };
  }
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
    `Approve the extension ${info.name} for ${where} on ${machines.join(", ")}, at rev ${info.rev}`,
    info.skills.length ? `it hands these skills to every session in that scope: ${info.skills.join(", ")}` : "it holds no skills",
  ];
  if (info.secrets.length) parts.push(`its commands get the secrets ${info.secrets.join(", ")}, and no session's environment does`);
  // The question here names every kind of command the local question names, or a yes here grants commands nobody was told of.
  if (info.forge?.length) parts.push(`it provides the forge of every project in that scope: the commands ${info.forge.join(", ")}, which run on each machine with that machine's own logins`);
  if (info.rules?.length) parts.push(`it holds the rules ${info.rules.join(", ")}, which act when an event in that scope happens and may run its commands`);
  if (info.actions?.length) parts.push(`it offers the actions ${info.actions.map((a) => a.id).join(", ")}, which run its commands when the reader clicks the link in a reply`);
  if (info.sources?.length) parts.push(`it runs ${info.sources.map((x) => `the source ${x.id} every ${x.every}`).join(", ")} on ${info.owner?.name ?? "the machine that holds the extension"} only, with its secrets, and turns what they print into events that its rules act on, such as a new thread`);
  if (info.panels?.length) parts.push(`it runs ${info.panels.map((x) => `the panel ${x.id} every ${x.every}`).join(", ")} on ${info.owner?.name ?? "the machine that holds the extension"} only, with its secrets, and shows the rows they print to every client of the scope; no code of it runs in a client`);
  if (info.unsupported.length) parts.push(`it declares ${info.unsupported.join(", ")}, which this version of covey does not run`);
  return parts.join("; ");
}

type Reach = Awaited<ReturnType<ExtensionFleet["reach"]>>;

/** `put`, `sync`, `approve` and `list` on the machines `--on` names. */
async function onMachines(request: Exclude<ExtensionVerb, { action: "list" } | { action: "fleet" } | { action: "owner" }>, here: Rpc, fleet: ExtensionFleet, names: string[]): Promise<LoopOutcome> {
  const lower = names.map((n) => n.toLowerCase());
  if (lower.includes(fleet.here.toLowerCase())) return { ok: false, lines: [`${fleet.here} is this machine; --on names the machines the files go to`] };
  const targets = await fleet.reach(names);
  if (request.action === "save" || request.action === "remove") return { ok: false, lines: [`covey admin extension ${request.action} acts on this machine; use put or sync to bring another machine up to date`] };
  if (request.action === "disable" || request.action === "enable") return { ok: false, lines: [`covey admin extension ${request.action} acts on this machine: the switch is each machine's own, and put and sync never send it`] };
  const from = "from" in request && request.from ? await fleet.reach([request.from]) : null;
  if (from && !from.reached.length) return { ok: false, lines: from.errors };
  const source = from ? from.reached[0]!.rpc : here;
  const { extensions } = (await source.call("extension.list", {})) as { extensions: ExtensionInfo[] };
  const held = extensions.find((e) => e.name === request.name);
  if (!held) return { ok: false, lines: [`${from?.reached[0]?.name ?? fleet.here} holds no extension named ${request.name}`] };
  if (request.action === "approve") return approveOn(here, held, targets);
  const owner = "owner" in request && request.owner ? await ownerOf(request.owner, here, held, targets, fleet) : undefined;
  if (owner && "error" in owner) return { ok: false, lines: [owner.error] };
  return sendTo(request.action, source, held, targets, owner);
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
async function sendTo(action: "put" | "sync", source: Rpc, held: ExtensionInfo, targets: Reach, owner?: ExtensionOwner): Promise<LoopOutcome> {
  if (action === "sync" && (held.state !== "approved" || !held.approvedHash)) return { ok: false, lines: [`${held.name} is ${held.state} on the source${held.reason ? `: ${held.reason}` : ""}; there is no approved set to send`] };
  const bundle = (await source.call("extension.export", { name: held.name })) as ExtensionBundle;
  if (action === "sync" && bundle.hash !== held.approvedHash) return { ok: false, lines: [`the files of ${held.name} changed while they were read; nothing was sent`] };
  const lines = [...targets.errors];
  let ok = !targets.errors.length;
  for (const m of targets.reached) {
    const r = await sendOne(action, m, bundle, owner);
    lines.push(`${m.name}: ${r.line}`);
    ok &&= r.ok;
  }
  return { ok, lines };
}

/** One machine's answer: the line, and whether the act did what was asked. A suspended extension did not. */
interface Sent { line: string; ok: boolean }

async function sendOne(action: "put" | "sync", m: FleetMachine, bundle: ExtensionBundle, owner?: ExtensionOwner): Promise<Sent> {
  try {
    const { extensions } = (await m.rpc.call("extension.list", {})) as { extensions: ExtensionInfo[] };
    const rev = extensions.find((e) => e.name === bundle.name)?.rev ?? null;
    const put = (await m.rpc.call("extension.put", { bundle, rev, ...(owner ? { owner } : {}) })) as ExtensionInfo;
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
  const machines = ready.map((r) => r.m.name);
  await here.call("admin.ask", { summary: `Approve the extension ${held.name} on ${machines.join(", ")}`, details: approvalQuestion(held, machines), command: { type: "extension.approve", name: held.name, hash: held.hash, rev: held.rev } });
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

/** The machine `--owner` names, as an owner: this one, or one of the machines the verb reaches. */
async function ownerOf(name: string, here: Rpc, held: ExtensionInfo, targets: Reach, fleet: ExtensionFleet): Promise<ExtensionOwner | { error: string }> {
  if (name.toLowerCase() === fleet.here.toLowerCase()) return fleet.hereId ? { id: fleet.hereId, name: fleet.here } : { error: `cannot tell the id of ${fleet.here}` };
  const hit = targets.reached.find((m) => m.name.toLowerCase() === name.toLowerCase());
  if (hit?.info) return { id: hit.info.machineId, name: hit.info.name };
  const other = await fleet.reach([name]);
  const m = other.reached[0];
  return m?.info ? { id: m.info.machineId, name: m.info.name } : { error: other.errors[0] ?? `${name} did not say who it is` };
}

/**
 * `covey admin extension owner <name> --to <machine>`: move the machine that
 * runs the sources. It is the reader's act: they are asked first, here, and
 * covey names every machine that holds the extension and what it does. The
 * new owner starts with an empty record, so its first run makes no event.
 */
async function setOwner(request: Extract<ExtensionVerb, { action: "owner" }>, here: Rpc, fleet: ExtensionFleet): Promise<LoopOutcome> {
  const { extensions } = (await here.call("extension.list", {})) as { extensions: ExtensionInfo[] };
  const held = extensions.find((e) => e.name === request.name);
  if (!held) return { ok: false, lines: [`this machine holds no extension named ${request.name}`] };
  if (!held.sources?.length) return { ok: false, lines: [`${held.name} has no sources, so it has no owner to move`] };
  const owner = await ownerOf(request.to, here, held, { reached: [], errors: [] }, fleet);
  if ("error" in owner) return { ok: false, lines: [owner.error] };
  const holders = await fleet.all();
  const rows: { name: string; rpc: Rpc }[] = [{ name: fleet.here, rpc: here }];
  for (const m of holders.reached) {
    const l = (await m.rpc.call("extension.list", {})) as { extensions: ExtensionInfo[] };
    if (l.extensions.some((e) => e.name === held.name && JSON.stringify(e.scope) === JSON.stringify(held.scope))) rows.push({ name: m.name, rpc: m.rpc });
  }
  if (!rows.some((r) => r.name.toLowerCase() === owner.name.toLowerCase())) return { ok: false, lines: [`${owner.name} holds no ${held.name} at this scope; send it with covey admin extension put ${held.name} --on ${owner.name}`] };
  await here.call("admin.ask", { summary: `Make ${owner.name} run the sources of the extension ${held.name}`, details: `Now ${held.owner?.name ?? fleet.here} runs them. The first run on ${owner.name} records what it sees and makes no event, and no other machine runs them`, command: { type: "extension.setOwner", name: held.name, owner } });
  const lines = holders.missed.map((m) => `${m.name} did not answer: ${m.why}; it keeps the owner it has until you run this again`);
  let ok = true;
  for (const r of rows) {
    try { await r.rpc.call("extension.setOwner", { name: held.name, owner }); lines.push(`${r.name}: the owner of ${held.name} is ${owner.name}`); } catch (e) { ok = false; lines.push(`${r.name}: refused: ${said(e)}`); }
  }
  return { ok, lines };
}
