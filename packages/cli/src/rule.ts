/**
 * `covey rule test <event.json>` (#251, step 4): which rules match one event,
 * and which actions would run. It runs nothing: the daemon plans the act and
 * stops, so a command of a `run` action is never started from here.
 *
 *   covey rule test event.json      the file holds {"kind": "timer.fired", "data": {…}}
 *   covey rule test -               the same, on stdin
 *
 * The rules are the ones in force for this thread's own project. `parseRuleArgs`
 * and `describeRuleTest` are pure, so a test proves them with no daemon.
 */
import { readFileSync } from "node:fs";
import { PROTOCOL_VERSION, type RuleTestReport } from "@covey/protocol";
import { LOOP_CLIENT, openRpc, type Rpc } from "./loop.js";

export interface RuleRequest { event: { kind: string; data?: Record<string, unknown> } }

export const RULE_USAGE = `  covey rule test <event.json|->
                             say which rules match the event in the file ({"kind": "pr.merged",
                             "data": {"role": "author"}}) and which actions would run for this
                             thread's project. It runs nothing`;

/** Read `covey rule test FILE`. The file is read here, on the machine of the agent. */
export function parseRuleArgs(argv: string[], read: (path: string) => string = (p) => readFileSync(p === "-" ? 0 : p, "utf8")): { request: RuleRequest } | { error: string } {
  const rest = argv.slice(1).filter((a, i, all) => a !== "--thread" && a !== "--port" && all[i - 1] !== "--thread" && all[i - 1] !== "--port");
  if (rest[0] !== "test") return { error: rest[0] ? `covey rule does not know ${rest[0]}; the one verb is test` : "covey rule needs a word after it: test" };
  const file = rest[1];
  if (!file) return { error: "covey rule test needs the file that holds the event, or - for stdin" };
  let raw: unknown;
  try { raw = JSON.parse(read(file)); } catch (e) { return { error: `could not read an event from ${file}: ${e instanceof Error ? e.message : String(e)}` }; }
  const o = raw as { kind?: unknown; data?: unknown } | null;
  if (!o || typeof o !== "object" || typeof o.kind !== "string") return { error: `${file} must hold one object with a "kind"` };
  if (o.data !== undefined && (!o.data || typeof o.data !== "object" || Array.isArray(o.data))) return { error: `"data" in ${file} must be one object` };
  return { request: { event: { kind: o.kind, ...(o.data ? { data: o.data as Record<string, unknown> } : {}) } } };
}

/** The report as lines. Pure. */
export function describeRuleTest(r: RuleTestReport): string[] {
  const lines = [`event: ${r.event.kind} ${JSON.stringify(r.event.data)}`];
  if (r.from) lines.push(`from ${r.from}`);
  if (r.matched.length === 0) lines.push("no rule matches this event: covey does nothing about it");
  for (const m of r.matched) lines.push(`  matches ${m.rule} (${m.source}): ${m.actions.join(", ")}`);
  if (r.plan.length) lines.push("would run, in this order:", ...r.plan.map((p, i) => `  ${i + 1}. ${p.action}   (rule ${p.rule})`));
  for (const n of r.notInForce) lines.push(`  not in force: the extension ${n.extension}, ${n.why}`);
  lines.push("", "nothing was run");
  return lines;
}

export async function runRule(request: RuleRequest, env: { threadId: string | undefined; port: number }, connect: (url: string) => Promise<Rpc> = openRpc): Promise<{ ok: boolean; lines: string[] }> {
  if (!env.threadId) return { ok: false, lines: ["this command speaks for a covey thread: run it inside one (COVEY_THREAD_ID is set there), or pass --thread <id>"] };
  let rpc: Rpc;
  try { rpc = await connect(`ws://127.0.0.1:${env.port}`); } catch (e: unknown) { return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${e instanceof Error ? e.message : String(e)}`] }; }
  try {
    await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT, threadId: env.threadId });
    const report = (await rpc.call("rule.test", { threadId: env.threadId, ...request })) as RuleTestReport;
    return { ok: true, lines: describeRuleTest(report) };
  } catch (e: unknown) {
    return { ok: false, lines: [e instanceof Error ? e.message : String(e)] };
  } finally {
    rpc.close();
  }
}
