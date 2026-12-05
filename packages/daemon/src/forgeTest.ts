/**
 * `covey forge test` (#251, step 2): try a forge preset against a real
 * pull request, and say which verb is wrong and why.
 *
 * An agent that wrote a preset proves it here. Every read runs through the
 * same path the watch uses (`callVerb`), so a verb that passes here is a verb
 * the watch can read. A write verb is never run: this is a person's or an
 * `auto` policy's act, and a test of a preset is neither. The report says only
 * whether the preset gives it.
 */
import type { ForgeTestReport, ForgeTestRow } from "@covey/protocol";
import { callVerb, type Preset, type RunCommand } from "./integrate/preset.js";
import { isVerb, READ_VERBS, VERBS, VERB_NAMES, type VerbName } from "./integrate/verbs.js";
import { runCommand } from "./extensionCommand.js";
import { EngineError } from "./engine.js";

/** What the test tries the verbs with. A missing one skips the verbs that need it. */
export interface ForgeTestInput {
  cwd: string;
  branch: string | null;
  base: string;
  pr: number | null;
  issue: number | null;
}

const short = (v: unknown) => {
  const text = v === null ? "null: none" : JSON.stringify(v);
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
};

/** The input of each read verb, or the sentence that says why there is none. */
function inputFor(verb: VerbName, i: ForgeTestInput): Record<string, unknown> | string {
  switch (VERBS[verb].takes) {
    case "nothing": return {};
    case "base": return { base: i.base };
    case "branch": return i.branch ? { branch: i.branch } : "this thread has no branch; pass --branch";
    default: return verb === "runIssue" || verb === "issue" ? (i.issue ? { number: i.issue } : "this thread took no issue; pass --issue N") : i.pr ? { number: i.pr } : "this thread has no pull request; pass --pr N";
  }
}

async function tryVerb(preset: Preset, verb: VerbName, input: Record<string, unknown>, cwd: string, run: RunCommand): Promise<{ row: ForgeTestRow; answer?: unknown }> {
  try {
    const { answer, ms } = await callVerb(preset, verb, input, cwd, run);
    return { row: { verb, mode: "read", status: "ok", detail: short(answer), ms }, answer };
  } catch (e) {
    return { row: { verb, mode: "read", status: "failed", detail: e instanceof Error ? e.message : String(e) } };
  }
}

export async function runForgeTest(preset: Preset, input: ForgeTestInput, one?: { verb: string; args?: Record<string, unknown> }, run: RunCommand = runCommand): Promise<ForgeTestReport> {
  const head = { name: preset.name, source: preset.source, ...(preset.refused ? { refused: preset.refused } : {}) };
  if (one) {
    if (!isVerb(one.verb)) throw new EngineError("bad_request", `"${one.verb}" is not a forge verb; the verbs are ${VERB_NAMES.join(", ")}`);
    if (VERBS[one.verb].mode === "write") throw new EngineError("forbidden", `${one.verb} writes, and covey runs a write only when a person or an auto policy asked for that act; \`covey forge test\` never does`);
    const r = await tryVerb(preset, one.verb, one.args ?? {}, input.cwd, run);
    return { preset: head, rows: [r.row], ...(r.row.status === "ok" ? { answer: r.answer } : {}) };
  }
  const rows: ForgeTestRow[] = [];
  for (const verb of READ_VERBS) {
    const given = inputFor(verb, input);
    if (typeof given === "string") rows.push({ verb, mode: "read", status: "skipped", detail: given });
    else rows.push((await tryVerb(preset, verb, given, input.cwd, run)).row);
  }
  for (const verb of VERB_NAMES.filter((v) => VERBS[v].mode === "write")) {
    rows.push({ verb, mode: "write", status: "skipped", detail: preset.verbs[verb] ? "the preset gives it; a test never runs a write" : `this forge has no \`${verb}\`` });
  }
  return { preset: head, rows };
}
