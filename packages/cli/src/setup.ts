/**
 * `covey setup`: this machine's setup checklist (#252), from a shell.
 *
 * The covey chat reads it to set a machine up with the reader, and a reader
 * may run it too. The daemon reads every row on its own machine; this asks,
 * prints one line per row, and exits. It reads and never changes anything,
 * so any thread may run it, and so may a shell that is no thread at all.
 */
import { PROTOCOL_VERSION, type SetupRow } from "@covey/protocol";
import { setupLine, setupTodo } from "@covey/client";
import { LOOP_CLIENT, openRpc, type LoopOutcome, type Rpc } from "./loop.js";

export const SETUP_USAGE = `  covey setup                this machine's setup checklist: Claude Code, gh, Tailscale,
                             glab and the Android SDK, each with what is wrong and the
                             ! command that mends it`;

/** Read `covey setup`. It takes no words. */
export function parseSetupArgs(argv: string[]): { request: Record<string, never> } | { error: string } {
  const flags = new Set(["--port"]);
  const rest = argv.slice(1).filter((a, i, all) => !a.startsWith("--") && !flags.has(all[i - 1] ?? ""));
  return rest.length ? { error: `covey setup takes nothing after it, not ${rest[0]}` } : { request: {} };
}

/** The checklist as lines an agent or a reader can act on. Pure. */
export function describeSetup(rows: SetupRow[]): string[] {
  const todo = setupTodo(rows).filter((r) => r.need !== "optional");
  const last = todo.length === 0
    ? "Nothing required or recommended is missing."
    : "A login is the reader's to do. Type the ! command in a covey thread, or the same command without the ! in a terminal on this machine. The tool's own flow asks for the credential.";
  return [...rows.map(setupLine), "", last];
}

/** Ask the local daemon. Every failure is a sentence. */
export async function runSetup(env: { port: number }, connect: (url: string) => Promise<Rpc> = openRpc): Promise<LoopOutcome> {
  let rpc: Rpc;
  try {
    rpc = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${message(e)}`, "Start one with `covey`, which also opens the TUI, or with `covey daemon`."] };
  }
  try {
    await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT });
    const { rows } = (await rpc.call("machine.setup", {})) as { rows: SetupRow[] };
    return { ok: true, lines: describeSetup(rows) };
  } catch (e) {
    const m = message(e);
    return { ok: false, lines: [/unknown method machine\.setup/.test(m) ? "the covey daemon on this machine is older than `covey setup`: update it, then run this again" : m] };
  } finally {
    rpc.close();
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
