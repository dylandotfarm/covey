/**
 * The relay of a question from a daemon to a daemon (#306). The other dial
 * between daemons is the reader of the copies, `copySync.ts`.
 *
 * A spawned thread asks its supervisor first (#54). When the supervisor is a
 * thread on another machine of the fleet, the daemon of the thread that asks
 * dials the supervisor's daemon and sends `ask.relay`. The check-ins of a
 * member go the same way, as `checkIn.relay`. Nothing else crosses this way:
 * no daemon starts, moves or answers anything on another machine. The answer
 * goes from the supervisor's own CLI (`covey answer --on`), as `covey admin
 * --on` does.
 *
 * The address and the token come from the peer list the TUI gives every
 * daemon (`machine.peers`, `readPeers`). The machine must say the same id and
 * the same fleet at `hello`, or this sends nothing: an address can come to
 * name another machine, and the reader drew the fleet's line on purpose. The
 * one relay that crosses it is to the covey chat, whose reach is every fleet.
 *
 * The whole exchange is bounded, not the dial alone, because a laptop that
 * sleeps can take the connection and then stop answering.
 */
import { fleetKey, fleetOf } from "@covey/client";
import { PROTOCOL_VERSION, type AskRelay, type AskRelayAnswer, type CheckInRelay, type MachineInfo, type PeerMachine } from "@covey/protocol";

/** How long one try may take, from the dial to the answer. As `PEER_BUDGET_MS` in the CLI. */
export const RELAY_BUDGET_MS = 10_000;

/** The name this daemon gives at `hello` when it dials a peer. */
export const RELAY_CLIENT = "covey-relay";

/** One request and its answer over one socket. */
export interface RelayRpc {
  call(method: string, params: unknown): Promise<unknown>;
  close(): void;
}

/** The machine this daemon is, as the relay checks a peer against it. */
export interface RelayHere {
  machineId: string;
  fleet: string | null | undefined;
  /** The covey chat supervises across fleets, so its relay is not held to one. */
  everyFleet?: boolean;
}

/**
 * The peer `machineId` names, or null. Only a peer with an address and an id
 * counts: the id is what the pointer names.
 */
export function peerFor(peers: PeerMachine[], machineId: string): PeerMachine | null {
  return peers.find((p) => p.machineId === machineId && typeof p.url === "string") ?? null;
}

/** A machine's address with its token on it, as the daemon reads one off a socket's URL. */
export function withToken(url: string, token: string | undefined): string {
  return token ? `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : url;
}

/**
 * Send one relay to the machine `machineId` names. Throws with one sentence
 * when the machine cannot be reached or is not the machine the peer list says;
 * the caller keeps the request and tries again.
 */
export function relayAsk(here: RelayHere, peers: PeerMachine[], machineId: string, params: AskRelay, connect?: (url: string) => Promise<RelayRpc>, budgetMs?: number): Promise<AskRelayAnswer> {
  return relayTo(here, peers, machineId, "ask.relay", params, connect, budgetMs);
}

/** The same for the check-in of the threads on this machine, whose supervisor is on that one. */
export function relayCheckIn(here: RelayHere, peers: PeerMachine[], machineId: string, params: CheckInRelay): Promise<AskRelayAnswer> {
  return relayTo(here, peers, machineId, "checkIn.relay", params);
}

async function relayTo(
  here: RelayHere,
  peers: PeerMachine[],
  machineId: string,
  method: "ask.relay" | "checkIn.relay",
  params: AskRelay | CheckInRelay,
  connect: (url: string) => Promise<RelayRpc> = openRelayRpc,
  budgetMs = RELAY_BUDGET_MS,
): Promise<AskRelayAnswer> {
  const peer = peerFor(peers, machineId);
  if (!peer) throw new Error("the machine is not in this machine's list of the fleet");
  let rpc: RelayRpc | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = { over: false };
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { late.over = true; reject(new Error(`no answer in ${budgetMs / 1000}s`)); }, budgetMs);
    timer.unref?.();
  });
  const exchange = (async () => {
    const opened = await connect(withToken(peer.url, peer.token));
    // A socket that opens after the budget ran out is closed at once.
    if (late.over) { opened.close(); throw new Error("gave up"); }
    rpc = opened;
    const info = (await opened.call("hello", { protocolVersion: PROTOCOL_VERSION, client: RELAY_CLIENT })) as MachineInfo;
    if (info.machineId !== machineId) throw new Error(`the address ${peer.url} now answers as another machine (${info.name})`);
    if (!here.everyFleet && fleetKey(fleetOf(info.settings?.fleet)) !== fleetKey(fleetOf(here.fleet))) throw new Error(`${info.name} is in another fleet`);
    return (await opened.call(method, params)) as AskRelayAnswer;
  })();
  exchange.catch(() => {});
  try {
    return await Promise.race([exchange, budget]);
  } finally {
    clearTimeout(timer);
    (rpc as RelayRpc | null)?.close();
  }
}

/** A socket to a peer with node's own `WebSocket`. No push is read: the relay subscribes to nothing. */
export async function openRelayRpc(url: string): Promise<RelayRpc> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("connection refused"));
  });
  let id = 0;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  ws.onmessage = (e) => {
    let m: { id?: unknown; ok?: boolean; result?: unknown; error?: { message?: string } };
    try { m = JSON.parse(String(e.data)); } catch { return; }
    if (typeof m.id !== "number") return;
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.ok) w.resolve(m.result);
    else w.reject(new Error(m.error?.message ?? "the daemon refused"));
  };
  ws.onclose = () => { for (const w of waiting.values()) w.reject(new Error("the daemon closed the connection")); waiting.clear(); };
  return {
    call: (method, params) => new Promise((resolve, reject) => {
      const n = ++id;
      waiting.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params }));
    }),
    close: () => ws.close(),
  };
}
