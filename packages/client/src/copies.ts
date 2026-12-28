/**
 * Reading and continuing the conversations of a machine that is away.
 *
 * Every daemon keeps a copy of the conversations of its fleet. When a machine
 * does not answer, a client asks the machines that do for that copy, paints it
 * where the machine's own rows would stand, and offers to go on with a
 * conversation there. The TUI, the page and the phone read the rules here, so
 * the three make one offer in the same words.
 *
 * Covey never continues a conversation by itself. A link that drops for a
 * moment would then make two conversations of one, so the reader says yes.
 */
import type { CopyShell, CopySource, Project, RpcMethodName, RpcMethods, Thread } from "@covey/protocol";
import type { ConnState } from "./client.js";

/** One connected machine that may hold a copy. */
export interface CopyHolder {
  key: string;
  /** This client's own machine: a copy there is the one that cannot go away. */
  local?: boolean;
  rpc<M extends RpcMethodName>(method: M, params: RpcMethods[M]["params"], timeoutMs?: number): Promise<RpcMethods[M]["result"]>;
}

/** The copy a client uses for a machine that is away. */
export interface HeldCopy {
  /** The machine that holds it, and that a conversation goes on on. */
  key: string;
  machineId: string;
  source: CopySource;
}

/** How long to wait for a machine to say what it holds. */
const ASK_MS = 10_000;
/** How long a continue may take: it may clone the project first. */
export const CONTINUE_WAIT_MS = 11 * 60_000;
/** Dials with no answer before a machine reads as away, and not as a link that blinked. */
const AWAY_DIALS = 3;

/** Whether a machine is away, and not between two sockets. */
export function machineIsAway(conn: ConnState, dials: number): boolean {
  return conn !== "connected" && (conn === "offline" || dials >= AWAY_DIALS);
}

/** The best copy of the machine `machineId`: the one on this client's own machine, else the newest. */
export async function findCopy(holders: CopyHolder[], machineId: string): Promise<{ held: HeldCopy; shell: CopyShell } | null> {
  const found = await Promise.all(holders.map(async (h) => {
    // A daemon from before the copies refuses the method, and holds none.
    const s = await h.rpc("copy.status", {}, ASK_MS).catch(() => null);
    const source = s?.sources.find((x) => x.machineId === machineId);
    return source ? { h, source } : null;
  }));
  const best = found.filter((x) => x !== null).sort((a, b) => Number(!!b.h.local) - Number(!!a.h.local) || (b.source.syncedAt ?? "").localeCompare(a.source.syncedAt ?? ""));
  for (const { h, source } of best) {
    const shell = await h.rpc("copy.shell", { machineId }).catch(() => null);
    if (shell) return { held: { key: h.key, machineId, source }, shell };
  }
  return null;
}

/**
 * Fold a copy into what a client holds for the machine that is away. A client
 * that was connected keeps its own rows, which are as new as the copy or
 * newer, and takes only what the copy knows and it cannot: which
 * conversations went on elsewhere.
 */
export function foldCopy(at: { projects: Map<string, Project>; threads: Map<string, Thread> }, shell: CopyShell): void {
  const empty = at.projects.size === 0 && at.threads.size === 0;
  for (const p of shell.projects) if (empty || p.movedTo) at.projects.set(p.id, p);
  for (const t of shell.threads) if (empty || t.movedTo) at.threads.set(t.id, t);
}

/** The question before a conversation goes on on another machine. The last sentence is what a person reads. */
export function continuePrompt(away: string, here: string): string {
  return `${away} does not answer. Work that ${away} did not push stays there. Continue this conversation on ${here}?`;
}
export const continueYes = (here: string): string => `Continue on ${here}`;
export const continueNo = (away: string): string => `Wait for ${away}`;

/** What a client says when the conversation opened on the other machine. */
export function continuedLine(here: string): string {
  return `This conversation continues on ${here}`;
}

/** What a client says about a message that waits for a machine that is away, when a copy is there. */
export function waitingLine(away: string, here: string): string {
  return `${away} does not answer, and your message waits. ${here} can continue this conversation`;
}
