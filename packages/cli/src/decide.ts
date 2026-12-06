/**
 * `covey decide` (#313): ask this machine's decision model typed questions
 * about a state, and print the typed answers.
 *
 *   covey decide < request.json         the request on stdin
 *   covey decide request.json           or in a file
 *
 * The request is `{"state": …, "questions": {…}}` and the answer is JSON on
 * stdout, one object. An extension command calls it, and so may an agent.
 * The daemon holds the key and calls the host, so the caller never sees the
 * key. A failure is exit code 1 and one line on stderr that names the cause.
 * `parseDecideArgs` is pure, so a test proves it with no daemon.
 */
import { readFileSync } from "node:fs";
import { PROTOCOL_VERSION, type DecisionReport } from "@covey/protocol";
import { LOOP_CLIENT, openRpc, type Rpc } from "./loop.js";

export interface DecideRequest { state: unknown; questions: unknown }

export const DECIDE_USAGE = `  covey decide [request.json|-]
                             ask this machine's decision model. The request is JSON on stdin or
                             in the file: {"state": {…}, "questions": {"name": {"type": "choice",
                             "instructions": "…", "criteria": {"a": "…", "b": "…"}}}}. The types are
                             noul, choice and score. The answer is JSON on stdout, with the
                             probability (p) of each answer and whether it meets the threshold (sure)`;

/** Read `covey decide [FILE]`. The daemon checks each question; this checks only that the input is one object. */
export function parseDecideArgs(argv: string[], read: (path: string) => string = (p) => readFileSync(p === "-" ? 0 : p, "utf8")): { request: DecideRequest } | { error: string } {
  const rest = argv.slice(1).filter((a, i, all) => a !== "--thread" && a !== "--port" && all[i - 1] !== "--thread" && all[i - 1] !== "--port");
  if (rest.length > 1) return { error: `covey decide takes one file at most, not ${rest.length}` };
  const file = rest[0] ?? "-";
  if (file.startsWith("--")) return { error: `covey decide does not know ${file}` };
  let raw: unknown;
  try { raw = JSON.parse(read(file)); } catch (e) { return { error: `could not read a request from ${file === "-" ? "stdin" : file}: ${e instanceof Error ? e.message : String(e)}` }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "the request must be one object with \"state\" and \"questions\"" };
  const o = raw as { state?: unknown; questions?: unknown };
  return { request: { state: o.state, questions: o.questions } };
}

export async function runDecide(request: DecideRequest, env: { threadId: string | undefined; port: number }, connect: (url: string) => Promise<Rpc> = openRpc): Promise<{ ok: boolean; lines: string[] }> {
  let rpc: Rpc;
  try { rpc = await connect(`ws://127.0.0.1:${env.port}`); } catch (e: unknown) { return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${e instanceof Error ? e.message : String(e)}`] }; }
  try {
    await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT, ...(env.threadId ? { threadId: env.threadId } : {}) });
    const report = (await rpc.call("decision.ask", { ...(env.threadId ? { threadId: env.threadId } : {}), state: request.state, questions: request.questions })) as DecisionReport;
    return { ok: true, lines: [JSON.stringify(report)] };
  } catch (e: unknown) {
    return { ok: false, lines: [e instanceof Error ? e.message : String(e)] };
  } finally {
    rpc.close();
  }
}
