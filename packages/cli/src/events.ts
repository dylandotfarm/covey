/**
 * `covey events` (#251, step 3): read the journal of events.
 *
 *   covey events                       the newest events of this machine
 *   covey events --mine                only this thread's
 *   covey events --kind pr.merged      one kind
 *   covey events --batch B             the events of one poll, with what each caused
 *
 * A person at a terminal and an agent in a thread both run it. It reads and
 * never writes: the journal holds what happened and what each rule did about
 * it, so "why did covey archive that thread?" has an answer to read.
 * `parseEventsArgs` and `describeEvents` are pure, so a test proves them with
 * no daemon.
 */
import { PROTOCOL_VERSION, type EventsQuery, type JournalEntry } from "@covey/protocol";
import { LOOP_CLIENT, openRpc, type Rpc } from "./loop.js";

export interface EventsRequest {
  query: EventsQuery;
  /** Only the thread that runs the command. */
  mine: boolean;
  json: boolean;
}

export const EVENTS_USAGE = `  covey events [--mine] [--thread ID] [--kind K] [--batch B] [--since 2h] [--limit N] [--json]
                             read the journal of events, newest first: what happened on this
                             machine, and what each rule did about it. Rows are kept for 72 hours.
                             --since takes a time like 90s, 15m, 2h or 3d`;

const FLAGS = new Set(["--thread", "--kind", "--batch", "--since", "--limit", "--port"]);

/** `90s`, `15m`, `2h`, `3d` as milliseconds, or null. */
export function spanMs(v: string): number | null {
  const m = /^(\d+)([smhd])$/u.exec(v);
  if (!m) return null;
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}

/** Read `covey events …`. An error is a sentence for the shell, never a throw. */
export function parseEventsArgs(argv: string[], now: () => number = Date.now): { request: EventsRequest } | { error: string } {
  const request: EventsRequest = { query: {}, mine: false, json: false };
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (flag === "--mine") { request.mine = true; continue; }
    if (flag === "--json") { request.json = true; continue; }
    if (!FLAGS.has(flag)) return { error: `covey events does not know ${flag}` };
    const v = rest[++i];
    if (v === undefined || v.startsWith("--")) return { error: `${flag} needs a value` };
    if (flag === "--thread") request.query.thread = v;
    else if (flag === "--kind") request.query.kind = v;
    else if (flag === "--batch") request.query.batch = v;
    else if (flag === "--limit") {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) return { error: `--limit needs a whole number of 1 or more, not ${v}` };
      request.query.limit = n;
    } else if (flag === "--since") {
      const ms = spanMs(v);
      if (ms === null) return { error: `--since needs a time like 90s, 15m, 2h or 3d, not ${v}` };
      request.query.since = new Date(now() - ms).toISOString();
    }
  }
  return { request };
}

/** The journal as lines a person or an agent reads. Pure. */
export function describeEvents(rows: JournalEntry[]): string[] {
  if (rows.length === 0) return ["no events match: the journal keeps 72 hours, and only what this machine decided"];
  const lines: string[] = [];
  for (const { event: e, actions } of rows) {
    const cause = e.cause ? `  caused by ${e.cause.slice(0, 8)}` : "";
    const label = e.links.map((l) => l.label).join(" ");
    lines.push(`${e.at.slice(0, 19).replace("T", " ")}  ${e.kind.padEnd(24)} ${e.thread ? `thread ${e.thread.slice(0, 8)}` : `source ${e.source}${"key" in e && e.key ? ` key ${e.key.slice(0, 40)}` : ""}`}  event ${e.id.slice(0, 8)}  batch ${e.batch.slice(0, 8)}${label ? `  ${label}` : ""}${cause}`);
    for (const a of actions) lines.push(`    ${a.rule} → ${a.action}: ${a.state}${a.detail ? ` (${a.detail})` : ""}`);
  }
  return lines;
}

export async function runEvents(
  request: EventsRequest,
  env: { threadId: string | undefined; port: number },
  connect: (url: string) => Promise<Rpc> = openRpc,
): Promise<{ ok: boolean; lines: string[] }> {
  if (request.mine && !env.threadId) return { ok: false, lines: ["--mine names this thread, and COVEY_THREAD_ID is not set: run it inside a thread, or pass --thread <id>"] };
  const query: EventsQuery = request.mine && !request.query.thread ? { ...request.query, thread: env.threadId } : request.query;
  let rpc: Rpc;
  try {
    rpc = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e: unknown) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${e instanceof Error ? e.message : String(e)}`] };
  }
  try {
    await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT, ...(env.threadId ? { threadId: env.threadId } : {}) });
    const { events } = (await rpc.call("events.list", query)) as { events: JournalEntry[] };
    return { ok: true, lines: request.json ? [JSON.stringify(events, null, 2)] : describeEvents(events) };
  } catch (e: unknown) {
    return { ok: false, lines: [e instanceof Error ? e.message : String(e)] };
  } finally {
    rpc.close();
  }
}
