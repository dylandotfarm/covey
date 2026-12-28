/**
 * `covey check-in`: how often a supervisor hears of the threads it spawned.
 *
 * Covey sends the check-ins by itself, so an agent needs this command only to
 * change the interval of a thread, to stop its check-ins, or to see what each
 * one is set to. The daemon that holds the spawned thread keeps the record and
 * accepts a change from the thread that spawned it alone. `--on <machine>`
 * names another machine of the fleet, as it does for `covey answer`.
 */
import { PROTOCOL_VERSION, TIMER_MAX_MS, TIMER_MIN_MS, threadShownStatus, type MachineInfo, type Thread } from "@covey/protocol";
import { parseTimer, timerLabel } from "@covey/client";
import { reachMachine } from "./admin.js";
import { parentOf } from "./answer.js";
import { LOOP_CLIENT, openRpc, type LoopEnv, type LoopOutcome, type Rpc } from "./loop.js";
import { PEER_BUDGET_MS } from "./threads.js";

export type CheckInRequest = ({ kind: "list" } | { kind: "set"; everyMs: number | null; thread?: string }) & { on?: string };

export const CHECK_IN_USAGE = `  covey check-in [--on <machine>]
                             the threads you spawned, and how often covey tells you of
                             each one. A thread that finishes, fails or merges reaches you
                             at once; one that still works reaches you at its interval
  covey check-in <time>|off [<thread>] [--on <machine>]
                             change the interval of one thread, or of every live thread
                             you spawned on that machine. <time> is 10m, 1h or 1h30m,
                             from 1m to 6h. off stops every check-in of the thread`;

export function parseCheckInArgs(argv: string[]): { request: CheckInRequest } | { error: string } {
  const rest = argv.slice(1);
  const words: string[] = [];
  let on: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--on" || a === "--thread" || a === "--port") {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) return { error: `${a} needs a value` };
      if (a === "--on") on = v;
    } else if (a.startsWith("--")) return { error: `unknown flag ${a}` };
    else words.push(a);
  }
  const where = on ? { on } : {};
  const [time, thread, extra] = words;
  if (time === undefined) return { request: { kind: "list", ...where } };
  if (extra !== undefined) return { error: `name one time and one thread, not ${extra} as well` };
  const ms = time === "off" ? null : parseTimer(time);
  if (ms !== null && typeof ms !== "number") {
    return { error: `${time} is not an interval covey can use. Write a time from ${timerLabel(TIMER_MIN_MS)} to ${timerLabel(TIMER_MAX_MS)}, for example 10m, 1h or 1h30m, or off` };
  }
  return { request: { kind: "set", everyMs: ms, ...(thread ? { thread } : {}), ...where } };
}

/** One line for each thread. */
export function describeCheckIn(t: Thread, nowMs: number): string {
  const every = t.checkIn === undefined || t.checkIn === null ? "not set yet" : t.checkIn.everyMs === null ? "off" : `every ${timerLabel(t.checkIn.everyMs)} while it works`;
  const last = t.checkIn?.key ? `, last told ${timerLabel(Math.max(0, nowMs - Date.parse(t.checkIn.at)))} ago` : "";
  return `${t.id.slice(0, 8)} "${t.title}" (${threadShownStatus(t)}): ${every}${last}`;
}

export async function runCheckIn(request: CheckInRequest, env: LoopEnv, connect: (url: string) => Promise<Rpc> = openRpc, budgetMs = PEER_BUDGET_MS): Promise<LoopOutcome> {
  if (!env.threadId) return { ok: false, lines: ["this command speaks for a covey thread: run it inside one (COVEY_THREAD_ID is set there), or pass --thread <id>"] };
  const hello = { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT, threadId: env.threadId };
  let rpc: Rpc;
  try {
    rpc = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const opened: Rpc[] = [];
  try {
    const info = (await rpc.call("hello", hello)) as MachineInfo;
    const there = request.on ? await reachMachine(rpc, info, request.on, connect, budgetMs, opened, true) : null;
    if (there && "error" in there) return { ok: false, lines: [there.error] };
    // Said again with this thread: the daemon there reads who asks from it.
    if (there) await there.rpc.call("hello", hello);
    return await onMachine(there?.rpc ?? rpc, request, env.threadId, there?.name ?? info.name);
  } catch (e) {
    return { ok: false, lines: [e instanceof Error ? e.message : String(e)] };
  } finally {
    rpc.close();
    for (const o of opened) o.close();
  }
}

async function onMachine(rpc: Rpc, request: CheckInRequest, me: string, machine: string): Promise<LoopOutcome> {
  const snap = (await rpc.call("shell.snapshot", {})) as { threads: Thread[] };
  const mine = snap.threads.filter((t) => parentOf(t) === me && !t.reviewOf && !t.archivedAt && !t.movedTo);
  if (mine.length === 0) return { ok: request.kind === "list", lines: [`you spawned no live thread on ${machine}. For another machine, add --on <machine>`] };
  if (request.kind === "list") return { ok: true, lines: mine.map((t) => describeCheckIn(t, Date.now())) };
  const { thread, everyMs } = request;
  const picked = thread ? mine.filter((t) => t.id.startsWith(thread)) : mine;
  if (thread && picked.length !== 1) {
    return { ok: false, lines: [picked.length ? `${thread} names ${picked.length} threads: ${picked.map((t) => t.id.slice(0, 12)).join(", ")}` : `you spawned no live thread named ${thread} on ${machine}`] };
  }
  for (const t of picked) await rpc.call("command", { commandId: crypto.randomUUID(), type: "thread.checkIn", threadId: t.id, everyMs });
  return { ok: true, lines: picked.map((t) => everyMs === null
    ? `${t.id.slice(0, 8)} "${t.title}": check-ins are off. Its questions still reach you`
    : `${t.id.slice(0, 8)} "${t.title}": every ${timerLabel(everyMs)} while it works, and at once when it finishes or fails`) };
}
