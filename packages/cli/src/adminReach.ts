/**
 * How far the chat that runs `covey admin` may act.
 *
 * There is a covey chat, a chat for a fleet and a chat for a project. They
 * run the same verbs, and only the reach differs: every fleet, one fleet, or
 * one project on the machines that pool it. The daemon reads the level from
 * the key the session holds and says it in `admin.check`, so this file never
 * decides who the caller is.
 *
 * On the chat's own machine the daemon refuses what is out of reach. A verb
 * with `--on` reaches the other machine as an ordinary client, so the refusal
 * for it is here. It is a gate and not a sandbox, as the whole tier is.
 */
import { projectPool } from "@covey/client";
import type { AdminReach, Project } from "@covey/protocol";
import type { AdminRequest, AdminSnapshot } from "./admin.js";
import type { Rpc } from "./loop.js";

/** The caller's reach, or a refusal by name from the daemon. A daemon older than the levels says none: its chat is one per fleet. */
export async function readReach(rpc: Rpc): Promise<AdminReach> {
  const r = (await rpc.call("admin.check", {})) as Partial<AdminReach> | undefined;
  return { ...r, level: r?.level ?? "fleet" };
}

/** Whether `--on` crosses the line between fleets. */
export function everyFleet(reach: AdminReach): boolean {
  return reach.level === "covey";
}

/** Why a project chat may not run this verb, or null when the project's own rows decide. */
export function reachError(request: AdminRequest, reach: AdminReach): string | null {
  if (reach.level !== "project") return null;
  const title = reach.title ?? "one project";
  const wide = "Ask the fleet chat or the covey chat for it";
  if (request.kind === "project.create") return `this is the chat of the project ${title}, so it makes no other project. ${wide}`;
  if (request.kind === "project.delete") return `this is the chat of the project ${title}, and it goes when the project goes, so it deletes no project. ${wide}`;
  const machine = ("scope" in request && typeof request.scope === "object" && "machine" in request.scope)
    || request.kind === "decisions" || request.kind === "token.rotate" || request.kind === "extension";
  return machine ? `this is the chat of the project ${title}, so it changes nothing that belongs to a whole machine. ${wide}` : null;
}

/** What the caller may name on one machine: all of it, or the project of a project chat and its threads. */
export function withinReach(snap: AdminSnapshot, reach: AdminReach): AdminSnapshot {
  if (reach.level !== "project") return snap;
  const mine = (p: Project) => (reach.pool ? projectPool(p) === reach.pool : p.id === reach.projectId);
  const projects = snap.projects.filter(mine);
  const ids = new Set(projects.map((p) => p.id));
  return { ...snap, projects, threads: snap.threads.filter((t) => ids.has(t.projectId)) };
}
