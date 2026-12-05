/**
 * Actions (#277): read and check, and nothing else. Pure.
 *
 * An action is a command in an extension's manifest, with an `id`, a `label`
 * and a `run` argument list. An agent's reply may offer it as a link,
 * `[label](covey:run/<id>)`, and the reader's click runs it. The reply names
 * the id and nothing else, so it can never choose the command.
 *
 * This version takes no arguments: a field called `args` is refused by name,
 * so a manifest that expects them does not run without them.
 */
import type { ExtensionAction } from "@covey/protocol";
import { durationMs, SOURCE_DEFAULT_TIMEOUT_MS, SOURCE_MAX_TIMEOUT_MS } from "./sourceConfig.js";

export const MAX_ACTIONS = 30;
export const MAX_ACTION_LABEL = 80;

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

/** One action of a manifest. */
export interface ActionDef extends ExtensionAction {
  run: string[];
  timeoutMs: number;
}

/** The `actions` key of a manifest, or what is wrong with it. Every `./` path must be a file the hash covers. */
export function readActions(raw: unknown, files: Map<string, Buffer>): ActionDef[] | { error: string } {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return { error: `"actions" in the manifest must be a list of actions` };
  if (raw.length > MAX_ACTIONS) return { error: `"actions" holds at most ${MAX_ACTIONS} actions` };
  const out: ActionDef[] = [];
  for (const a of raw) {
    const o = a as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "an action is one object" };
    if (typeof o.id !== "string" || !ID.test(o.id)) return { error: `an action needs an "id" of lowercase letters, digits, dots, dashes and underscores, not ${JSON.stringify(o.id)}` };
    const id = o.id;
    if (out.some((x) => x.id === id)) return { error: `the action ${id} is written twice` };
    if ("args" in o) return { error: `the action ${id} has "args": this version of covey runs an action with no arguments, so a reply cannot hand a value to the command` };
    const bad = Object.keys(o).find((k) => !["id", "label", "run", "timeout"].includes(k));
    if (bad) return { error: `"${bad}" of the action ${id} is not a field; the fields are id, label, run and timeout` };
    if (typeof o.label !== "string" || !o.label.trim() || o.label.length > MAX_ACTION_LABEL) return { error: `"label" of the action ${id} is a string of 1 to ${MAX_ACTION_LABEL} characters` };
    const run = o.run;
    if (!Array.isArray(run) || run.length === 0 || run.some((x) => typeof x !== "string" || x.includes("\0"))) return { error: `the "run" of the action ${id} must be a list of strings: the program, then its arguments` };
    for (const x of run as string[]) if (x.startsWith("./") && !files.has(x.slice(2))) return { error: `the "run" of the action ${id} names ${x}, and the extension holds no such file` };
    let timeoutMs = SOURCE_DEFAULT_TIMEOUT_MS;
    if (o.timeout !== undefined) {
      const t = durationMs(o.timeout);
      if (t === null || t < 1000 || t > SOURCE_MAX_TIMEOUT_MS) return { error: `"timeout" of the action ${id} is a time like 30s or 2m, from 1s to ${SOURCE_MAX_TIMEOUT_MS / 60_000}m` };
      timeoutMs = t;
    }
    out.push({ id, label: o.label.trim(), run: run as string[], timeoutMs });
  }
  return out;
}
