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
 * Step 1a acts on this machine alone, so `--on` is refused here. The fleet
 * route is step 1b.
 */
import { projectPool } from "@covey/client";
import type { ExtensionInfo, ExtensionScope, Project } from "@covey/protocol";
import type { LoopOutcome, Rpc } from "./loop.js";

/** The scope as the agent typed it. A project is resolved against this machine's projects. */
export type ExtensionScopeArg = { kind: "covey" } | { kind: "fleet"; fleet: string } | { kind: "project"; project: string };

export type ExtensionVerb =
  | { kind: "extension"; action: "list" }
  | { kind: "extension"; action: "save"; name: string; scope: ExtensionScopeArg; rev?: number }
  | { kind: "extension"; action: "approve" | "remove"; name: string };

export const EXTENSION_USAGE = `  covey admin extension list
                             the extensions on this machine, with each one's scope, rev and state
  covey admin extension save <name> --covey | --fleet <name> | --project <P> [--rev N]
                             record the directory <COVEY_HOME>/extensions/<name>/ at a scope.
                             It writes from the rev it read, or from --rev, and a machine at
                             another rev refuses. A change of files or scope needs approval again.
  covey admin extension approve <name>
                             asks the reader first; a changed file suspends the extension
  covey admin extension remove <name>
                             asks the reader first, and takes the directory away`;

/** Read the words after `extension`. An error is a sentence for the shell. */
export function parseExtension(
  action: string | undefined, name: string | undefined, flags: Map<string, string | true>,
): { request: ExtensionVerb } | { error: string } {
  if (action === "list" && name === undefined) return { request: { kind: "extension", action: "list" } };
  if (action !== "save" && action !== "approve" && action !== "remove") return { error: "covey admin extension takes list, save, approve or remove" };
  if (!name) return { error: `covey admin extension ${action} needs the name of an extension` };
  if (action !== "save") return { request: { kind: "extension", action, name } };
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

/** Run one extension verb against this machine's daemon. */
export async function runExtension(request: ExtensionVerb, rpc: Rpc): Promise<LoopOutcome> {
  const { extensions } = (await rpc.call("extension.list", {})) as { extensions: ExtensionInfo[] };
  if (request.action === "list") return { ok: true, lines: renderExtensions(extensions) };
  const held = extensions.find((e) => e.name === request.name);
  if (request.action === "save") return save(request, held, rpc);
  if (!held) return { ok: false, lines: [`this machine holds no extension named ${request.name}; save it first`] };
  if (request.action === "remove") {
    await rpc.call("extension.remove", { name: held.name, rev: held.rev });
    return { ok: true, lines: [`removed ${held.name}`] };
  }
  if (!held.hash) return { ok: false, lines: [`${held.name} cannot be approved: ${held.reason}`] };
  const done = (await rpc.call("extension.approve", { name: held.name, hash: held.hash, rev: held.rev })) as ExtensionInfo;
  return { ok: true, lines: [`approved ${done.name} at rev ${done.rev}`] };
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
