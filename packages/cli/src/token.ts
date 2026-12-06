/**
 * The machine token outside a covey session, and its rotation (#319).
 *
 * The token opens a daemon to anyone who holds it. An agent that prints it
 * puts it in the model's context and in the thread's transcript, and the
 * redactor can take it out of the transcript only. So nothing covey prints
 * for an agent carries it: `covey info` shows it to a person at a terminal of
 * their own, and to nothing else (`tokenHidden`). `covey token rotate` makes a
 * new one, and prints none of it either.
 */
import { PROTOCOL_VERSION, type MachineAccess, type MachineInfo, type PeerMachine } from "@covey/protocol";
import type { LoopOutcome, Rpc } from "./loop.js";
import { dialPeer, type Reached } from "./admin.js";

export const TOKEN_USAGE = `covey token rotate   give this machine a new token, and tell the other machines of the fleet

Run it in a terminal of your own, on the machine whose token you rotate. The old
token then opens nothing, and every socket it let in is closed. Covey puts the new
token into the peer list of every other machine that answers, and into the saved
machines of the covey TUI on this machine. It prints no token.

A connection over the tailnet needs no token, so most clients carry on. A phone or a
page that reached this machine with the old token needs the new one: run
\`covey info\` in a terminal of your own on this machine.`;

/**
 * Why `covey info` must not print the token here, or null when it may.
 *
 * Four cases hide it. A covey session sets `COVEY_THREAD_ID`, and a tool call
 * of Claude Code sets `CLAUDECODE`: what it prints goes to the model. A
 * command run with `!` in the composer, and the shell of ctrl+`, set
 * `COVEY_SHELL`: the output of a `!` command goes to the agent as a turn, and
 * the shell's output is redacted, so a token there would read `[secret]`
 * anyway. And output that goes to no terminal goes to a program, which is
 * where an agent of another kind reads it. A person who needs the token runs
 * the command in a terminal of their own.
 */
export function tokenHidden(env: NodeJS.ProcessEnv, isTTY: boolean): string | null {
  if (env.COVEY_THREAD_ID || env.CLAUDECODE) return "hidden: this runs in an agent's session, and the model reads what it prints";
  if (env.COVEY_SHELL) return "hidden: this runs in a covey shell, and covey keeps its output";
  if (!isTTY) return "hidden: the output goes to a program, not to a terminal";
  return null;
}

/** What `covey token rotate` and `covey admin token rotate` need from outside. */
export interface RotateEnv {
  connect: (url: string) => Promise<Rpc>;
  budgetMs: number;
  /** Put the new token where this machine's own TUI saved the old one; answer how many entries changed. */
  saveLocal?: (old: string, next: string) => number;
}

/**
 * Rotate the token of the machine `here` speaks to, then put the new token
 * into the peer list of every machine that holds the old one.
 *
 * No daemon dials a daemon, so this command does the dialling, as
 * `covey threads` does. Each other machine is reached with its own token,
 * which the rotation does not change. A machine that does not answer keeps the
 * old token in its list, and the line says so: the covey TUI sends every
 * machine its list again when it connects, with the token it learned.
 */
export async function rotateToken(here: Rpc, info: MachineInfo, env: RotateEnv): Promise<LoopOutcome> {
  const before = (await here.call("machine.access", {})) as MachineAccess & { fleet?: PeerMachine[] };
  const { token } = (await here.call("machine.rotateToken", {})) as { token: string };
  const lines = [`rotated the token of ${info.name}. The old token opens nothing, and the sockets it let in are closed`];
  const opened: Rpc[] = [];
  try {
    const others = (before.peers ?? before.fleet ?? []).filter((p) => p.machineId !== info.machineId);
    const answers = await Promise.all(others.map((p) => dialPeer(p, env.connect, env.budgetMs, opened)));
    for (const a of answers) lines.push("why" in a ? `${a.name} did not answer: ${a.why}. Its peer list keeps the old token until the covey TUI sends the list again` : await tellPeer(a, info, before.token, token));
  } finally {
    for (const o of opened) o.close();
  }
  const saved = env.saveLocal?.(before.token, token) ?? 0;
  if (saved) lines.push(`the covey TUI on this machine saved the new token for ${saved === 1 ? "one machine" : `${saved} machines`}`);
  lines.push(`a phone or a page that reached ${info.name} with the old token needs the new one: run \`covey info\` in a terminal of your own on ${info.name}`);
  return { ok: true, lines };
}

/** Put the new token into one machine's peer list, where the old one stood. */
async function tellPeer(r: Reached, self: MachineInfo, old: string, next: string): Promise<string> {
  try {
    const access = (await r.rpc.call("machine.access", {})) as MachineAccess & { fleet?: PeerMachine[] };
    const { machines, changed } = withNewToken(access.peers ?? access.fleet ?? [], self.machineId, old, next);
    if (!changed) return `${r.name} holds no token for ${self.name}, so its peer list does not change`;
    await r.rpc.call("command", { type: "machine.peers", machines, commandId: crypto.randomUUID() });
    return `${r.name}: its peer list now holds the new token`;
  } catch (e) {
    return `${r.name} did not take the new token: ${e instanceof Error ? e.message : String(e)}. Its peer list keeps the old one`;
  }
}

/**
 * A peer list with the new token where the old one stood: in the entry for
 * this machine, or in any entry that carried the old token. An entry with no
 * token reaches the machine over the tailnet and gets none.
 */
export function withNewToken(peers: PeerMachine[], machineId: string, old: string, next: string): { machines: PeerMachine[]; changed: boolean } {
  let changed = false;
  const machines = peers.map((p) => {
    if (!p.token || (p.machineId !== machineId && p.token !== old)) return p;
    if (p.token === next) return p;
    changed = true;
    return { ...p, token: next };
  });
  return { machines, changed };
}

/** `covey token rotate`, from a terminal of the reader's own. */
export async function runTokenRotate(argv: string[], port: number, threadId: string | undefined, env: RotateEnv): Promise<LoopOutcome> {
  if (argv[1] !== "rotate" || argv.length > 2) return { ok: false, lines: [TOKEN_USAGE] };
  let rpc: Rpc;
  try {
    rpc = await env.connect(`ws://127.0.0.1:${port}`);
  } catch (e) {
    return { ok: false, lines: [`no covey daemon answers on port ${port}: ${e instanceof Error ? e.message : String(e)}`] };
  }
  try {
    // The thread goes to the daemon, which refuses a thread that is not the
    // covey chat. The check is the daemon's and not this command's.
    const info = (await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: "covey token", ...(threadId ? { threadId } : {}) })) as MachineInfo;
    return await rotateToken(rpc, info, env);
  } catch (e) {
    return { ok: false, lines: [e instanceof Error ? e.message : String(e)] };
  } finally {
    rpc.close();
  }
}
