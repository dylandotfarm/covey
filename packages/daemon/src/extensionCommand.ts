/**
 * The runner for the commands of an extension (#248, #251).
 *
 * A command is an argument list that covey starts as a process. Covey never
 * makes a shell string: every argument goes to the process as one argument,
 * and the input goes on stdin as JSON, so a title, a body or a branch can
 * never reach a shell that reads it.
 *
 * The runner bounds the work. A command has a time limit and a limit on the
 * bytes it prints. A command that exits with a non-zero code failed, and the
 * first line of its stderr is the reason that covey shows. The runner does
 * not decide whether the extension may run: that is `Extensions.commandEnv`,
 * which the caller asks first.
 */
import { spawn } from "node:child_process";
import { redactor } from "./redact.js";

export interface CommandSpec {
  /** The program and its arguments. `node` means the node that runs the daemon. */
  argv: string[];
  /** Where the command runs. */
  cwd: string;
  /** What the command reads on stdin. */
  stdin: string;
  /** What the command is given beside the daemon's own environment: the secrets its manifest names. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** The most that the command may print on stdout. */
  maxBytes?: number;
}

export interface CommandResult { stdout: string; ms: number }

/** A command that did not finish well. `message` is the reason, in one line. */
export class CommandFailed extends Error {}

export const COMMAND_TIMEOUT_MS = 30_000;
export const COMMAND_MAX_BYTES = 16 * 1024 * 1024;
const STDERR_KEEP = 16 * 1024;

/** The daemon's own environment without the one value that must never reach a command of an extension. */
function baseEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.COVEY_ADMIN_KEY;
  return env;
}

/**
 * The control characters of C0, DEL and C1. A terminal reads them as commands:
 * an escape in a reason that the TUI paints can move the cursor, change the
 * title or write the reader's clipboard (OSC 52).
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;

/**
 * The first line that says something, for a reason. A command of an extension
 * writes this line, and covey shows it in a panel, a note or a row, so each
 * control character becomes a space.
 */
export function firstLine(text: string): string {
  return text.split("\n").map((l) => l.replace(CONTROL, " ").trim()).find(Boolean) ?? "";
}

export function runCommand(spec: CommandSpec): Promise<CommandResult> {
  const [program, ...args] = spec.argv;
  if (!program) return Promise.reject(new CommandFailed("the command is empty"));
  const started = Date.now();
  const timeoutMs = spec.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const maxBytes = spec.maxBytes ?? COMMAND_MAX_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn(program === "node" ? process.execPath : program, args, {
      cwd: spec.cwd, env: { ...baseEnv(), ...spec.env }, stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so the time limit ends what the command started
      // too: a script's `sleep` would else hold the pipe open past the limit.
      detached: true,
    });
    const out: Buffer[] = [];
    let bytes = 0;
    let err = "";
    let failure: string | null = null;
    const stop = (why: string) => {
      failure ??= why;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    };
    const timer = setTimeout(() => stop(`${program} did not finish in ${Math.round(timeoutMs / 1000)} seconds`), timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      bytes += b.length;
      if (bytes > maxBytes) return stop(`${program} printed more than ${maxBytes} bytes`);
      out.push(b);
    });
    child.stderr.on("data", (b: Buffer) => { if (err.length < STDERR_KEEP) err += b.toString("utf8"); });
    child.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new CommandFailed(e.code === "ENOENT" ? `could not start ${program}: it is not installed, or not on the PATH of the daemon` : `could not start ${program}: ${e.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (failure) return reject(new CommandFailed(failure));
      // Redact the command's own secrets before `firstLine` cleans the text: a value that holds a control character matches only before the clean.
      const own = redactor(spec.env ?? {});
      if (code !== 0) return reject(new CommandFailed(firstLine(own ? own(err) : err) || `${program} exited with ${signal ?? `code ${code}`} and said nothing`));
      resolve({ stdout: Buffer.concat(out).toString("utf8"), ms: Date.now() - started });
    });
    // A command that ends before it reads its input closes the pipe: that is
    // its own business, and the exit code says whether it was well.
    child.stdin.on("error", () => {});
    child.stdin.end(spec.stdin);
  });
}
