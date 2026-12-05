/**
 * `covey forge test` (#251, step 2): an agent that wrote a forge preset
 * proves it here, against a real pull request, before anyone approves it.
 *
 *   covey forge test                          every read verb, with this thread's own pull request
 *   covey forge test --verb pullRequest       one read, and its answer
 *   covey forge test --verb issue --args '{"number":12}'
 *
 * The daemon runs the verbs, because the commands run on its machine with its
 * logins, and checks each answer against the schema that covey owns. A write
 * verb is never run from here: a test of a preset is not an act a person or
 * an `auto` policy asked for. `parseForgeArgs` is pure, so a test proves what
 * each spelling asks for without a daemon.
 */
import { PROTOCOL_VERSION, type ForgeTestReport } from "@covey/protocol";
import { LOOP_CLIENT, openRpc, type Rpc } from "./loop.js";

export interface ForgeRequest {
  verb?: string;
  args?: Record<string, unknown>;
  pr?: number;
  issue?: number;
  branch?: string;
}

export const FORGE_USAGE = `  covey forge test [--verb V [--args JSON]] [--pr N] [--issue N] [--branch B]
                             try this project's forge preset. With no --verb, every read verb
                             runs against this thread's branch, pull request and issue, and
                             each answer is checked against its schema; a wrong one names the
                             field. With --verb, one read runs and its answer is printed.
                             A write verb never runs from here: it runs only when a person or
                             an auto policy asked for that act`;

const FLAGS: Record<string, "verb" | "args" | "pr" | "issue" | "branch"> = { "--verb": "verb", "--args": "args", "--pr": "pr", "--issue": "issue", "--branch": "branch" };

/** Read `covey forge …`. An error is a sentence for the shell, never a throw. */
export function parseForgeArgs(argv: string[]): { request: ForgeRequest } | { error: string } {
  const rest = argv.slice(1);
  if (rest[0] !== "test") return { error: rest[0] ? `covey forge does not know ${rest[0]}; the one verb is test` : "covey forge needs a word after it: test" };
  const request: ForgeRequest = {};
  for (let i = 1; i < rest.length; i++) {
    const flag = rest[i]!;
    if (flag === "--thread" || flag === "--port") { i++; continue; }
    const key = FLAGS[flag];
    if (!key) return { error: `covey forge test does not know ${flag}` };
    const v = rest[++i];
    if (v === undefined || v.startsWith("--")) return { error: `${flag} needs a value` };
    if (key === "pr" || key === "issue") {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) return { error: `${flag} needs a number, not ${v}` };
      request[key] = n;
    } else if (key === "args") {
      try {
        const a = JSON.parse(v) as unknown;
        if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("not an object");
        request.args = a as Record<string, unknown>;
      } catch { return { error: "--args needs one JSON object, for example --args '{\"number\":12}'" }; }
    } else request[key] = v;
  }
  if (request.args && !request.verb) return { error: "--args belongs to one verb: add --verb" };
  return { request };
}

/** The report as lines an agent reads in a tool result. Pure. */
export function describeForgeReport(r: ForgeTestReport): string[] {
  const where = r.preset.source === "built-in" ? "the built-in GitHub preset" : `the extension ${r.preset.name}`;
  const lines = [`forge: ${where}${r.preset.refused ? ` — it may not run: ${r.preset.refused}` : ""}`];
  for (const row of r.rows) {
    const mark = row.status === "ok" ? "ok     " : row.status === "failed" ? "FAILED " : "skipped";
    lines.push(`  ${mark} ${row.verb.padEnd(20)} ${row.mode === "write" ? "(write) " : ""}${row.detail}${row.ms !== undefined ? `  [${row.ms} ms]` : ""}`);
  }
  if (r.answer !== undefined) lines.push("", JSON.stringify(r.answer, null, 2));
  const failed = r.rows.filter((x) => x.status === "failed").length;
  lines.push("", failed ? `${failed} verb${failed === 1 ? "" : "s"} failed. Fix the command, or the answer it prints, and run the test again` : "every verb that could be tried passed its schema");
  return lines;
}

export async function runForge(
  request: ForgeRequest,
  env: { threadId: string | undefined; port: number },
  connect: (url: string) => Promise<Rpc> = openRpc,
): Promise<{ ok: boolean; lines: string[] }> {
  if (!env.threadId) return { ok: false, lines: ["this command speaks for a covey thread: run it inside one (COVEY_THREAD_ID is set there), or pass --thread <id>"] };
  const threadId = env.threadId;
  let rpc: Rpc;
  try {
    rpc = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e: unknown) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${e instanceof Error ? e.message : String(e)}`] };
  }
  try {
    await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT, threadId });
    const report = (await rpc.call("forge.test", { threadId, ...request })) as ForgeTestReport;
    return { ok: !report.rows.some((r) => r.status === "failed") && !report.preset.refused, lines: describeForgeReport(report) };
  } catch (e: unknown) {
    return { ok: false, lines: [e instanceof Error ? e.message : String(e)] };
  } finally {
    rpc.close();
  }
}
