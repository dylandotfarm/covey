/**
 * `covey sync`: the copies of the fleet's conversations that this machine keeps.
 *
 *   covey sync                    each machine it copies, and how new the copy is
 *   covey sync forget <machine>   drop the copy of one machine
 *
 * The daemon copies by itself, so there is no command that starts a copy. The
 * list is how a person sees, before a machine goes away, that the copy is there.
 */
import { PROTOCOL_VERSION, type CopySource } from "@covey/protocol";
import { LOOP_CLIENT, openRpc, type Rpc } from "./loop.js";

export type SyncRequest = { verb: "status" } | { verb: "forget"; machine: string };

export const SYNC_USAGE = `  covey sync                 the copies of the fleet's conversations on this machine: which
                             machines, how many conversations, and how new each copy is
  covey sync forget <machine>
                             drop the copy of one machine. A machine that is still in the
                             fleet is copied again`;

export function parseSyncArgs(argv: string[]): { request: SyncRequest } | { error: string } {
  const rest = argv.slice(1).filter((a, i, all) => a !== "--port" && all[i - 1] !== "--port");
  if (rest.length === 0) return { request: { verb: "status" } };
  if (rest[0] !== "forget") return { error: `covey sync does not know ${rest[0]}` };
  if (!rest[1] || rest.length > 2) return { error: "covey sync forget needs the name of one machine" };
  return { request: { verb: "forget", machine: rest[1] } };
}

const ago = (at: string, now: number): string => {
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 172_800 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86_400)}d ago`;
};

/** The list as lines. Pure. */
export function describeSync(s: { enabled: boolean; sources: CopySource[] }, now = Date.now()): string[] {
  const lines = s.enabled ? [] : ["this machine keeps no copies: the setting \"Keep copies of the fleet\" is off"];
  if (s.enabled && s.sources.length === 0) lines.push("no machine is copied yet: covey copies the machines of this fleet, and the terminal gives it the list when it connects");
  for (const x of s.sources) {
    const state = x.behind > 0 ? `${x.behind} still to read` : x.syncedAt ? "complete" : "not complete";
    lines.push(`${x.name.padEnd(16)} ${x.threads} conversation${x.threads === 1 ? "" : "s"}, ${state}${x.syncedAt ? `, read ${ago(x.syncedAt, now)}` : ""}${x.error ? `. The last try failed: ${x.error}` : ""}`);
  }
  return lines;
}

export async function runSync(
  request: SyncRequest, env: { threadId: string | undefined; port: number }, connect: (url: string) => Promise<Rpc> = openRpc,
): Promise<{ ok: boolean; lines: string[] }> {
  let rpc: Rpc;
  try {
    rpc = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e: unknown) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${e instanceof Error ? e.message : String(e)}`] };
  }
  try {
    await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT, ...(env.threadId ? { threadId: env.threadId } : {}) });
    const status = (await rpc.call("copy.status", {})) as { enabled: boolean; sources: CopySource[] };
    if (request.verb === "status") return { ok: true, lines: describeSync(status) };
    const at = status.sources.find((x) => x.name === request.machine || x.machineId === request.machine);
    if (!at) return { ok: false, lines: [`this machine holds no copy of ${request.machine}`] };
    await rpc.call("copy.forget", { machineId: at.machineId });
    return { ok: true, lines: [`dropped the copy of ${at.name}`] };
  } catch (e: unknown) {
    return { ok: false, lines: [e instanceof Error ? e.message : String(e)] };
  } finally {
    rpc.close();
  }
}
