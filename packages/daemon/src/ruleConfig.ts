/**
 * Rules in config (#251, step 4): read, check and merge the rules of the
 * extensions.
 *
 * A rule of an extension has the shape of a rule of the default table. The
 * file is the reader's and is trusted for nothing, so every field is checked
 * and a wrong one names the rule and the field. A rule is read only from an
 * extension that a person approved at that hash (`extensions.ts` asks).
 *
 * The narrowest scope wins for each rule id: the project over the fleet over
 * covey over the default table. `"off": true` switches one rule off and
 * leaves every other rule as it was. A rule the review gate needs is never
 * switched off and never replaced, and the edit that tries is refused by name.
 */
import { COVEY_EVENT_KINDS } from "@covey/protocol";
import { ACTION_NAMES, DEFAULT_RULES, type ActionName, type Rule, type RuleAction, type RuleSource, type RunAction } from "./rules.js";
import { isSourceKind } from "./sourceConfig.js";

/** The most time a rule may give a `run` action. */
export const RUN_MAX_TIMEOUT_MS = 10 * 60_000;
/** The most time a rule may give a `handles` run: the batch, and the thread it holds, wait for it (#313). */
export const HANDLES_MAX_TIMEOUT_MS = 5 * 60_000;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

/** A refusal. `gate` is set when the rule is one the review gate needs. */
export interface RuleError { error: string; gate?: true }

/** A rule as written in a file, before it is read into a `Rule`. */
export type RawRule = Record<string, unknown>;

/** `30s`, `2m` as milliseconds, or null. */
export function timeoutMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d+)([sm])$/u.exec(v);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "m" ? 60_000 : 1000);
}

/** The ids of the rules that an edit may not touch, with the reason of each. */
export function lockedRules(table: readonly Rule[] = DEFAULT_RULES): Map<string, string> {
  return new Map(table.filter((r) => r.locked).map((r) => [r.id, r.locked!]));
}

function readAction(rule: string, a: unknown, files: Map<string, Buffer>, panels: ReadonlySet<string>): RuleAction | { error: string } {
  if (typeof a === "string") {
    return (ACTION_NAMES as readonly string[]).includes(a) ? (a as ActionName) : { error: `the rule ${rule} names the action "${a}"; the actions are ${ACTION_NAMES.join(", ")}, and {"run": [...]}` };
  }
  const o = a as { run?: unknown; timeout?: unknown; newThread?: unknown; refresh?: unknown; handles?: unknown; worktree?: unknown } | null;
  if (o && typeof o === "object" && !Array.isArray(o) && "newThread" in o) return readNewThread(rule, o);
  if (o && typeof o === "object" && !Array.isArray(o) && "refresh" in o) return readRefresh(rule, o, panels);
  if (!o || typeof o !== "object" || Array.isArray(o) || !("run" in o)) return { error: `an action of the rule ${rule} is a name, {"run": [...]}, {"newThread": {...}} or {"refresh": "<panel>"}` };
  const argv = o.run;
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((x) => typeof x !== "string" || x.includes("\0"))) return { error: `the "run" of the rule ${rule} must be a list of strings: the program, then its arguments` };
  for (const x of argv as string[]) {
    if (x.startsWith("./") && !files.has(x.slice(2))) return { error: `the "run" of the rule ${rule} names ${x}, and the extension holds no such file` };
  }
  const out: RunAction = { run: argv as string[] };
  if (o.handles !== undefined && typeof o.handles !== "boolean") return { error: `"handles" of the rule ${rule} is true or false` };
  if (o.worktree !== undefined && typeof o.worktree !== "boolean") return { error: `"worktree" of the rule ${rule} is true or false` };
  if (o.worktree === true && o.handles !== true) return { error: `the rule ${rule} gives "worktree" without "handles": a command works in a thread's worktree only while covey holds the thread, and covey holds it only for a run that the batch waits for` };
  if (o.handles === true) out.handles = true;
  if (o.worktree === true) out.worktree = true;
  const max = out.handles ? HANDLES_MAX_TIMEOUT_MS : RUN_MAX_TIMEOUT_MS;
  if (o.timeout !== undefined) {
    const ms = timeoutMs(o.timeout);
    if (ms === null || ms < 1000 || ms > max) return { error: `the "timeout" of the rule ${rule} is a time like 30s or 2m, from 1s to ${max / 60_000}m${out.handles ? ", because the batch waits for a handles run" : ""}` };
    out.timeoutMs = ms;
  }
  return out;
}

/** `{"refresh": "files"}`: a panel of this same extension, run now. */
function readRefresh(rule: string, o: { refresh?: unknown } & Record<string, unknown>, panels: ReadonlySet<string>): RuleAction | { error: string } {
  if (Object.keys(o).some((k) => k !== "refresh")) return { error: `the "refresh" action of the rule ${rule} says more than "refresh"` };
  if (typeof o.refresh !== "string" || !o.refresh) return { error: `"refresh" of the rule ${rule} names a panel of this extension: {"refresh": "<panel id>"}` };
  if (!panels.has(o.refresh)) return { error: `the rule ${rule} refreshes the panel ${o.refresh}, and this extension has ${panels.size ? `the panels ${[...panels].join(", ")}` : "no panel"}` };
  return { refresh: o.refresh };
}

/** `{"newThread": {"project": "acme/api", "machine": "box"}}`. The brief is `data.brief` of the event, and there is no template. */
function readNewThread(rule: string, o: { newThread?: unknown } & Record<string, unknown>): RuleAction | { error: string } {
  if (Object.keys(o).some((k) => k !== "newThread")) return { error: `the "newThread" action of the rule ${rule} says more than "newThread"` };
  const n = o.newThread as { project?: unknown; machine?: unknown } | null;
  if (!n || typeof n !== "object" || Array.isArray(n)) return { error: `"newThread" of the rule ${rule} is one object: {"project": "…"}` };
  const bad = Object.keys(n).find((k) => k !== "project" && k !== "machine");
  if (bad) return { error: `"newThread.${bad}" of the rule ${rule} is not a field; there are no templates, the fields are "project" and "machine", and the brief is data.brief of the event` };
  if (typeof n.project !== "string" || !n.project.trim()) return { error: `"newThread.project" of the rule ${rule} names the project: its title, its id or its owner/repo` };
  if (n.machine !== undefined && (typeof n.machine !== "string" || !n.machine.trim())) return { error: `"newThread.machine" of the rule ${rule} is the name of a machine` };
  return { newThread: { project: n.project.trim(), ...(typeof n.machine === "string" ? { machine: n.machine.trim() } : {}) } };
}

function readOne(raw: unknown, files: Map<string, Buffer>, locked: Map<string, string>, panels: ReadonlySet<string>): Rule | RuleError {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "a rule is one object" };
  const o = raw as RawRule;
  if (typeof o.id !== "string" || !ID.test(o.id)) return { error: `a rule needs an "id" of lowercase letters, digits, dots, dashes and underscores, not ${JSON.stringify(o.id)}` };
  const id = o.id;
  const why = locked.get(id);
  if (why) return { gate: true, error: `the review gate needs ${id}: ${why}. An extension cannot switch it off or replace it` };
  if (o.off === true) {
    if (Object.keys(o).some((k) => k !== "id" && k !== "off")) return { error: `the rule ${id} is switched off and says more than that; give "off" alone` };
    return { id, on: [], do: [], off: true };
  }
  // `exclusive` drops the actions of every rule that is not exclusive, locked ones too, so a config rule never has it.
  if (o.exclusive !== undefined) return { error: `the rule ${id} says "exclusive", which only covey's own rules may: it would drop the actions of the rules the review gate needs` };
  if (o.off !== undefined && o.off !== false) return { error: `"off" of the rule ${id} is true or false` };
  const kinds = Array.isArray(o.on) ? o.on : [o.on];
  if (kinds.length === 0 || kinds.some((k) => !(COVEY_EVENT_KINDS as readonly unknown[]).includes(k) && !isSourceKind(k))) return { error: `the rule ${id} needs "on": an event kind, or a list of them (${COVEY_EVENT_KINDS.join(", ")}, or <extension>.<kind> for an event a source prints)` };
  const match: Record<string, string | number | boolean | null> = {};
  if (o.match !== undefined) {
    if (!o.match || typeof o.match !== "object" || Array.isArray(o.match)) return { error: `"match" of the rule ${id} is one object of exact values` };
    for (const [k, v] of Object.entries(o.match)) {
      if (v !== null && !["string", "number", "boolean"].includes(typeof v)) return { error: `"match.${k}" of the rule ${id} is a string, a number, a boolean or null: there is no expression language` };
      match[k] = v as string | number | boolean | null;
    }
  }
  if (o.role !== undefined) {
    if (o.role !== "author" && o.role !== "reviewer") return { error: `"role" of the rule ${id} is author or reviewer` };
    match.role = o.role;
  }
  if (!Array.isArray(o.do) || o.do.length === 0) return { error: `the rule ${id} needs "do": a list of actions` };
  const acts: RuleAction[] = [];
  const fromSource = kinds.some((k) => !(COVEY_EVENT_KINDS as readonly unknown[]).includes(k));
  for (const a of o.do) {
    // An event a source prints has no thread, and a built-in action acts on a thread.
    if (fromSource && typeof a === "string") return { error: `the rule ${id} is on an event a source prints, which has no thread, so the action "${a}" has nothing to act on; use {"run": [...]}, {"newThread": {...}} or {"refresh": "<panel>"}` };
    const r = readAction(id, a, files, panels);
    if (typeof r === "object" && "error" in r) return r;
    acts.push(r);
  }
  return { id, on: (Array.isArray(o.on) ? o.on : [o.on]) as string[], ...(Object.keys(match).length ? { match } : {}), do: acts };
}

/**
 * The rules a set of files holds: the `rules` key of the manifest and the
 * file `rules.json` (a list, or an object with `rules`). A bad rule gives the
 * reason; so does an id written twice.
 */
export function readRules(manifest: Record<string, unknown>, files: Map<string, Buffer>): Rule[] | RuleError {
  const raws: unknown[] = [];
  if (manifest.rules !== undefined) {
    if (!Array.isArray(manifest.rules)) return { error: `"rules" in the manifest must be a list of rules` };
    raws.push(...manifest.rules);
  }
  const file = files.get("rules.json");
  if (file) {
    let j: unknown;
    try { j = JSON.parse(file.toString("utf8")); } catch (e) { return { error: `rules.json is not JSON: ${e instanceof Error ? e.message : String(e)}` }; }
    const list = Array.isArray(j) ? j : (j as { rules?: unknown } | null)?.rules;
    if (!Array.isArray(list)) return { error: `rules.json must hold a list of rules, or an object with "rules"` };
    raws.push(...list);
  }
  const locked = lockedRules();
  const panels = new Set(Array.isArray(manifest.panels) ? (manifest.panels as { id?: unknown }[]).map((p) => p?.id).filter((x): x is string => typeof x === "string") : []);
  const seen = new Set<string>();
  const out: Rule[] = [];
  for (const raw of raws) {
    const r = readOne(raw, files, locked, panels);
    if ("error" in r) return r;
    if (seen.has(r.id)) return { error: `the rule ${r.id} is written twice` };
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

/** The rules of one approved extension, with where they came from. */
export interface ScopedRules { extension: string; hash: string; rank: 1 | 2 | 3; rules: Rule[] }

/**
 * The table in force for one project: the default table, then each scope from
 * the widest to the narrowest. A rule with an id that is already in the table
 * takes its place there, and a new id goes to the end. Pure.
 */
export function mergeRules(base: readonly Rule[], sets: readonly ScopedRules[]): Rule[] {
  const table = base.map((r) => ({ ...r }));
  const ordered = [...sets].sort((a, b) => a.rank - b.rank || a.extension.localeCompare(b.extension));
  for (const set of ordered) {
    const source: RuleSource = { extension: set.extension, hash: set.hash, rank: set.rank };
    for (const rule of set.rules) {
      const at = table.findIndex((r) => r.id === rule.id);
      // An off rule keeps the place and the words of the rule it switches off,
      // so a narrower scope that writes the id again brings it back.
      const next: Rule = rule.off ? { ...(at >= 0 ? table[at]! : rule), off: true, source } : { ...rule, source };
      if (at >= 0) table[at] = next;
      else table.push(next);
    }
  }
  return table;
}
