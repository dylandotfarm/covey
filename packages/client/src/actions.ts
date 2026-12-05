/**
 * Action links (#277): what a client reads and says. Pure.
 *
 * An agent's reply may hold `[open the workspace](covey:run/open-workspace)`.
 * The target is a scheme, a word and an id: `covey:run/<id>`. A client reads
 * it with string checks, never a pattern, and paints it live only when the id
 * names an action of an approved extension that reaches the thread's project.
 * A click is the reader's act, a client asks first, and the daemon runs the
 * command that the manifest names. The reply names which action and nothing more.
 *
 * Which messages may hold a live link is each client's rule and is the same
 * everywhere: the agent's own reply, and nothing else. A tool result, a note,
 * a message the reader sent and a file are text a reader or a page wrote.
 */
import type { ExtensionAction, ExtensionScope, ExtensionSummary } from "@covey/protocol";
import { fleetKey } from "./fleets.js";

/** The scheme and the verb of an action link. */
export const ACTION_PREFIX = "covey:run/";

/** The id an action link names, or null when the target is not one. An id is a lowercase letter or digit, then up to 63 of those, `.`, `_` and `-`. */
export function actionTarget(target: string): string | null {
  if (!target.startsWith(ACTION_PREFIX)) return null;
  const id = target.slice(ACTION_PREFIX.length);
  if (id.length === 0 || id.length > 64) return null;
  for (let i = 0; i < id.length; i++) {
    const c = id[i]!;
    const word = (c >= "a" && c <= "z") || (c >= "0" && c <= "9");
    if (!(word || (i > 0 && (c === "." || c === "_" || c === "-")))) return null;
  }
  return id;
}

/** An action a thread may offer, with the extension that defines it. */
export interface LiveAction extends ExtensionAction {
  extension: string;
}

function reaches(scope: ExtensionScope, ctx: { fleet: string; pool: string | null }): boolean {
  if (scope.kind === "covey") return true;
  if (scope.kind === "fleet") return fleetKey(scope.fleet) === fleetKey(ctx.fleet);
  return ctx.pool !== null && scope.pool === ctx.pool;
}

/**
 * The actions a thread's conversation paints live, by id: those of the
 * approved extensions of its machine that reach its project. An id that two
 * extensions both define is left out, as the daemon refuses it, so a link is
 * never live where a click would be refused for that reason.
 */
export function liveActions(extensions: readonly ExtensionSummary[] | undefined, ctx: { fleet: string; pool: string | null }): Map<string, LiveAction> {
  const out = new Map<string, LiveAction>();
  const twice = new Set<string>();
  for (const e of extensions ?? []) {
    if (e.state !== "approved" || !e.actions?.length || !reaches(e.scope, ctx)) continue;
    for (const a of e.actions) {
      if (out.has(a.id)) twice.add(a.id);
      else out.set(a.id, { ...a, extension: e.name });
    }
  }
  for (const id of twice) out.delete(id);
  return out;
}

/** The question a client asks before it runs an action. One question, so its words are written once. */
export function actionPrompt(action: LiveAction, machine: string): { title: string; detail: string } {
  return {
    title: `Run “${action.label}” on ${machine}?`,
    detail: `The extension ${action.extension} runs it, as you approved it. The reply that offered it cannot change what it runs.`,
  };
}
