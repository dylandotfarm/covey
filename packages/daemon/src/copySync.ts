/**
 * How this machine keeps its copies up to date: it reads, and the other
 * machine answers.
 *
 * This is the second place where a daemon dials a daemon, after the relay of
 * a question (`peerRelay.ts`). A client cannot do this work. The copy is for
 * the hour when the other machine is gone, so it must be made before, also
 * while no client is open. Two rules keep the exception narrow:
 *
 * - It *reads*. The one write is `copy.settle`, which tells a machine that a
 *   conversation of its own went on here while it was away.
 * - It stays inside the fleet. Each answer names the fleet of the machine that
 *   gave it, and a machine that is in another fleet has its copy dropped: the
 *   conversations of work do not lie on the machine at home.
 *
 * Every machine does this for itself, so there is no main copy and no order
 * to get right, and a machine never passes on what it copied.
 */
import { fleetKey, fleetOf } from "@covey/client";
import { PROTOCOL_VERSION, type MachineInfo, type PeerMachine, type SyncChanges, type SyncPart } from "@covey/protocol";
import type { Copies, CopyWant } from "./copies.js";
import { openRelayRpc, withToken, type RelayRpc } from "./peerRelay.js";

/** How often each machine is asked what changed. */
export const SYNC_TICK_MS = 10_000;
/** How long a machine that did not answer is left alone. */
export const SYNC_RETRY_MS = 30_000;
/** How long a machine of another fleet is left alone. A change of this machine's own fleet ends the wait. */
export const OTHER_FLEET_MS = 5 * 60_000;
/** The longest one call may take. A machine that sleeps can hold a socket open and say nothing. */
const CALL_MS = 60_000;
const DIAL_MS = 10_000;
/** How long one round reads content before it asks again what changed, so a first copy of gigabytes does not hold back today's words. */
const ROUND_MS = 20_000;

/** The name this daemon gives at `hello` when it reads a peer. */
export const SYNC_CLIENT = "covey-sync";

export interface CopySyncDeps {
  copies: Copies;
  machineId: string;
  fleet: () => string | null | undefined;
  enabled: () => boolean;
  peers: () => PeerMachine[];
  /** The machines that must hear that a conversation of theirs went on here. They are dialled with the copies switched off too. */
  owed: () => ReadonlySet<string>;
  /** A machine answered: tell it about the conversations that went on here. */
  answered: (machineId: string, call: RelayRpc["call"]) => Promise<void>;
  connect?: (url: string) => Promise<RelayRpc>;
  now?: () => number;
  log?: (m: string) => void;
}

interface Link { rpc: RelayRpc; machineId: string; name: string; fleet: string | null | undefined }

export class CopySync {
  private links = new Map<string, Link>();
  private busy = new Set<string>();
  private retryAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private fleetWas: string | null = null;

  constructor(private deps: CopySyncDeps) {}

  start(): void {
    this.timer = setInterval(() => { void this.tick(); }, SYNC_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const url of [...this.links.keys()]) this.drop(url);
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private drop(url: string): void {
    this.links.get(url)?.rpc.close();
    this.links.delete(url);
  }

  /** Read every machine that is due. A test calls it by hand. */
  async tick(): Promise<void> {
    const own = fleetKey(fleetOf(this.deps.fleet()));
    if (own !== this.fleetWas) { this.fleetWas = own; this.retryAt.clear(); }
    const on = this.deps.enabled();
    const owed = this.deps.owed();
    const peers = this.deps.peers().filter((p) => typeof p.url === "string" && p.machineId !== this.deps.machineId && (on || (p.machineId ? owed.has(p.machineId) : owed.size > 0)));
    for (const url of [...this.links.keys()]) if (!peers.some((p) => p.url === url)) this.drop(url);
    await Promise.all(peers.map((p) => this.syncPeer(p)));
  }

  private async syncPeer(peer: PeerMachine): Promise<void> {
    if (this.stopped || this.busy.has(peer.url) || (this.retryAt.get(peer.url) ?? 0) > this.now()) return;
    this.busy.add(peer.url);
    try {
      const link = this.links.get(peer.url) ?? await this.open(peer);
      const sameFleet = !link || await (this.deps.enabled() ? this.read(link) : this.settleOnly(link));
      if (sameFleet) this.retryAt.delete(peer.url);
      else { this.drop(peer.url); this.retryAt.set(peer.url, this.now() + OTHER_FLEET_MS); }
    } catch (e) {
      this.drop(peer.url);
      this.retryAt.set(peer.url, this.now() + SYNC_RETRY_MS);
      if (!this.stopped && peer.machineId) this.deps.copies.tried(peer.machineId, peer.name, why(e, peer.name), "");
    } finally {
      this.busy.delete(peer.url);
    }
  }

  /** Dial a machine and check that it is the one the list names. Null for this machine itself. */
  private async open(peer: PeerMachine): Promise<Link | null> {
    const dial = (this.deps.connect ?? openRelayRpc)(withToken(peer.url, peer.token));
    // A socket that opens after the wait is closed, or it stays open for ever.
    let late = false;
    dial.then((r) => { if (late) r.close(); }, () => {});
    const rpc = await within(dial, DIAL_MS).catch((e) => { late = true; throw e; });
    try {
      const info = (await within(rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: SYNC_CLIENT }), DIAL_MS)) as MachineInfo;
      if (info.machineId === this.deps.machineId) { rpc.close(); return null; }
      if (peer.machineId && info.machineId !== peer.machineId) throw new Error(`the address ${peer.url} now answers as another machine (${info.name})`);
      const link = { rpc, machineId: info.machineId, name: info.name, fleet: info.settings?.fleet };
      this.links.set(peer.url, link);
      return link;
    } catch (e) { rpc.close(); throw e; }
  }

  private sameFleet(fleet: string | null | undefined): boolean {
    return fleetKey(fleetOf(fleet)) === fleetKey(fleetOf(this.deps.fleet()));
  }

  /** The copies are switched off, and this machine still tells the other one what went on here. */
  private async settleOnly(link: Link): Promise<boolean> {
    if (!this.sameFleet(link.fleet)) return false;
    await this.deps.answered(link.machineId, (m, p) => within(link.rpc.call(m, p), CALL_MS));
    return true;
  }

  /** @returns false for a machine of another fleet. */
  private async read(link: Link): Promise<boolean> {
    const { copies } = this.deps;
    const call: RelayRpc["call"] = (m, p) => within(link.rpc.call(m, p), CALL_MS);
    const at = copies.cursor(link.machineId);
    const c = (await call("sync.changes", { since: at.rev, ...(at.store ? { store: at.store } : {}) })) as SyncChanges;
    if (this.stopped) return true;
    if (!this.sameFleet(c.fleet)) { copies.forget(link.machineId); return false; }
    copies.takeChanges(link.machineId, link.name, c);
    await this.deps.answered(link.machineId, call);
    const until = Date.now() + ROUND_MS;
    let want = copies.nextWant(link.machineId);
    while (want && !this.stopped && Date.now() < until) {
      await this.readThread(link.machineId, want, call);
      want = this.stopped ? null : copies.nextWant(link.machineId);
    }
    if (!want && !this.stopped) copies.tried(link.machineId, link.name, null, new Date(this.now()).toISOString());
    return true;
  }

  /** Read what one conversation has that the copy does not. */
  private async readThread(machine: string, w: CopyWant, call: RelayRpc["call"]): Promise<void> {
    const items = await this.readPart(machine, w, "items", { epoch: w.epoch, cursor: w.items }, call);
    // The words of an archived conversation go, and its transcript only when
    // the copy began while it was live: on a real machine the transcripts of
    // old conversations are gigabytes, and the words are enough to go on from.
    const skip = w.archived && w.lines === 0;
    const lines = skip ? items : await this.readPart(machine, w, "transcript", { epoch: items, cursor: items === w.epoch ? w.lines : 0 }, call);
    // A row went between the two reads, so the first part is stale. The thread
    // stays wanted, and the next pass reads both from the start.
    if (lines === items) this.deps.copies.wantDone(machine, w.threadId, w.rev);
  }

  /** @returns the epoch the part was read at. */
  private async readPart(machine: string, w: CopyWant, part: "items" | "transcript", from: { epoch: string; cursor: number }, call: RelayRpc["call"]): Promise<string> {
    let at = from;
    for (;;) {
      const p = (await call(`sync.${part}`, { threadId: w.threadId, epoch: at.epoch, cursor: at.cursor })) as SyncPart;
      if (this.stopped) return p.epoch;
      this.deps.copies.takePart(machine, w.threadId, part, p);
      if (!p.more) return p.epoch;
      at = { epoch: p.epoch, cursor: p.cursor };
    }
  }
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000}s`)), ms); timer.unref?.(); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

function why(e: unknown, name: string): string {
  const m = e instanceof Error ? e.message : String(e);
  return /unknown method sync\./.test(m) ? `${name} runs a covey from before conversations were copied: update it` : m;
}
