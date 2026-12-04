import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import xterm from "@xterm/headless";
import { SHELL_OUTPUT_CHARS, TERMINAL_SCROLLBACK_BYTES, type ShellRunItem, type TerminalEvent, type TerminalSignal } from "@covey/protocol";
import { findShell, shellEnv } from "./terminal.js";

/**
 * A command the reader ran from the composer with `!`.
 *
 * The thread's shell (`terminal.ts`) is driven through pipes, which is enough
 * for `ls` and not enough for `sudo`, a `[y/N]` prompt or `claude`. A `!`
 * command gets a pty. Node has none, and `node-pty` is native, so the pty is
 * made by `pty/covey-pty.py`, which uses the Python standard library only. A
 * machine with no `python3` still runs the command, through pipes, as the
 * thread's shell does.
 *
 * The command runs on the daemon's machine, in the thread's directory, for the
 * same reason the shell does: that is where the files are.
 */

/** The `exit` event's signal name when the reader closed the command. */
const HANG_UP = "SIGHUP";

/**
 * How long a command may sit with the cursor after some text before covey
 * reads it as a prompt that waits for an answer.
 *
 * A `[y/N]` prompt reads the keyboard with echo on, so the pty modes cannot
 * tell it from a build that is thinking. What tells them apart is the screen:
 * a prompt leaves the cursor at the end of a line it did not finish. A
 * progress bar can do that too, and then the panel opens for a build, which
 * costs the reader one key.
 */
export const PROMPT_STALL_MS = 800;

/** How often a running command's output is written into its item. */
export const OUTPUT_FLUSH_MS = 250;

/** Lines of output the screen keeps above the window. */
const SCREEN_SCROLLBACK = 5000;

/** What the helper says the program does with the keyboard. */
export type PtyMode = "cooked" | "noecho" | "raw";

/** Where the helper is, beside `src` and beside `dist` alike. */
export const PTY_HELPER = fileURLToPath(new URL("../pty/covey-pty.py", import.meta.url));

/** The Python that runs the helper, or null when the machine has none. */
export function findPython(env: NodeJS.ProcessEnv = process.env): string | null {
  const forced = env.COVEY_PYTHON?.trim();
  if (forced) return forced;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, "python3");
    if (existsSync(p)) return p;
  }
  return null;
}

export interface PtyHandlers {
  onOutput(data: string): void;
  onMode(mode: PtyMode): void;
  onExit(code: number | null, signal: string | null): void;
}

/**
 * One command in a pty, or in pipes when there is no Python.
 *
 * The helper's protocol is in `covey-pty.py`. This side keeps the scrollback,
 * so a client that attaches late paints the screen the command has now.
 */
export class PtyProcess {
  readonly pty: boolean;
  scrollback = "";
  ended = false;
  cols: number;
  rows: number;
  private child: ChildProcess;
  private exited = false;
  private modeBuf = "";
  private closing = false;
  private status: { code: number | null; signal: NodeJS.Signals | string | null } | null = null;

  constructor(o: { command: string; cwd: string; cols: number; rows: number; env?: NodeJS.ProcessEnv; python?: string | null }, private h: PtyHandlers) {
    this.cols = o.cols;
    this.rows = o.rows;
    const base = o.env ?? process.env;
    const env = shellEnv({ cols: o.cols, rows: o.rows, base });
    // Claude Code refuses to start inside another of its own sessions, and a
    // daemon an agent started carries the mark. `!claude /login` must start.
    delete env.CLAUDECODE;
    const shell = findShell(base);
    const python = o.python === undefined ? findPython(base) : o.python;
    this.pty = !!python;
    this.child = python
      ? spawn(python, [PTY_HELPER, String(o.cols), String(o.rows), shell, "-c", o.command], { cwd: o.cwd, env, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] })
      : spawn(shell, ["-c", o.command], { cwd: o.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const out = new StringDecoder("utf8");
    this.child.stdout!.on("data", (b: Buffer) => this.output(out.write(b)));
    const err = new StringDecoder("utf8");
    // The helper's stderr is its own traceback; the program's stderr is the pty.
    // Without a pty the program's stderr is a pipe of its own, and it goes in
    // with the rest, as a terminal would have shown it.
    this.child.stderr!.on("data", (b: Buffer) => this.output(err.write(b)));
    if (python) {
      const events = this.child.stdio[4] as NodeJS.ReadableStream;
      events.on("data", (b: Buffer) => this.events(b.toString("utf8")));
    }
    for (const s of [this.child.stdin, this.child.stdio[3]]) (s as NodeJS.WritableStream | null)?.on("error", () => { /* the command ended */ });
    this.child.on("error", (e) => { this.output(`covey: ${e.message}\r\n`); this.finish(127, null); });
    // `close` and not `exit`: it comes after every pipe has drained, so the
    // last thing the program wrote is in before the screen is read. The
    // helper says how the *program* ended, on fd 4; without a helper, or with
    // one that died, the child's own status is it.
    this.child.on("close", (code, signal) => {
      const said = this.status ?? { code, signal };
      this.finish(said.code, this.closing && said.signal ? HANG_UP : said.signal);
    });
  }

  write(data: string) {
    if (this.ended) return;
    // Without a pty there is no line discipline to turn ctrl+c into a signal.
    if (!this.pty && data === "\x03") { this.signal("int"); return; }
    this.child.stdin?.write(data);
  }

  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    if (this.ended || !this.pty) return;
    (this.child.stdio[3] as NodeJS.WritableStream).write(`resize ${cols} ${rows}\n`);
  }

  /** What `terminal.signal` asks for, as the key that sends it through a pty. */
  signal(signal: TerminalSignal) {
    if (this.ended) return;
    if (this.pty) {
      if (signal === "term") { this.close(); return; }
      this.child.stdin?.write(signal === "quit" ? "\x1c" : "\x03");
      return;
    }
    const sig = signal === "quit" ? "SIGQUIT" : signal === "term" ? "SIGTERM" : "SIGINT";
    try { process.kill(-this.child.pid!, sig); } catch { /* it ended */ }
  }

  /** Hang up, as closing a terminal window does. */
  close() {
    if (this.ended) return;
    this.closing = true;
    if (this.pty) (this.child.stdio[3] as NodeJS.WritableStream).write("hup\n");
    else try { process.kill(-this.child.pid!, "SIGHUP"); } catch { /* it ended */ }
    // A program that ignores the hang-up still has to go. The helper kills the
    // program's group first, so a program is never left without its helper.
    setTimeout(() => {
      if (this.ended) return;
      if (this.pty) (this.child.stdio[3] as NodeJS.WritableStream).write("kill\n");
      else try { process.kill(-this.child.pid!, "SIGKILL"); } catch { /* it ended */ }
    }, 3000).unref();
    setTimeout(() => { if (!this.ended) this.child.kill("SIGKILL"); }, 5000).unref();
  }

  private output(data: string) {
    if (!data) return;
    this.scrollback = (this.scrollback + data).slice(-TERMINAL_SCROLLBACK_BYTES);
    this.h.onOutput(data);
  }

  private events(chunk: string) {
    this.modeBuf += chunk;
    let at: number;
    while ((at = this.modeBuf.indexOf("\n")) >= 0) {
      const words = this.modeBuf.slice(0, at).split(" ");
      this.modeBuf = this.modeBuf.slice(at + 1);
      if (words[0] === "mode" && (words[1] === "cooked" || words[1] === "noecho" || words[1] === "raw")) this.h.onMode(words[1]);
      if (words[0] === "exit") {
        const code = words[1] === "-" ? null : Number(words[1]);
        this.status = { code, signal: words[2] === "-" || !words[2] ? null : words[2] };
      }
    }
  }

  private finish(code: number | null, signal: string | null) {
    if (this.exited) return;
    this.exited = true;
    this.ended = true;
    this.h.onExit(code, signal);
  }
}

/**
 * The command's screen, kept by an emulator so the text covey keeps is the
 * text the reader saw.
 *
 * Raw bytes are not that text. A progress bar rewrites one line a hundred
 * times with `\r`, and a tool that redraws moves the cursor up and writes
 * over what it wrote. An emulator settles all of that into the lines that
 * stand at the end.
 */
export class Screen {
  /** The program switched to the alternate screen at some point. */
  usedAlternate = false;
  private term: InstanceType<typeof xterm.Terminal>;

  constructor(cols: number, rows: number, o: { pipes?: boolean } = {}) {
    this.term = new xterm.Terminal({ cols, rows, scrollback: SCREEN_SCROLLBACK, allowProposedApi: true, convertEol: !!o.pipes });
    // Read at the sequence and not after the chunk: a program can enter the
    // alternate screen and leave it inside one write, and what it drew there
    // is gone by the time the chunk is parsed.
    this.term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      if (params.some((p) => p === 47 || p === 1047 || p === 1049)) this.usedAlternate = true;
      return false;
    });
  }

  write(data: string): Promise<void> {
    return new Promise((resolve) => this.term.write(data, resolve));
  }

  resize(cols: number, rows: number) { this.term.resize(cols, rows); }

  /** Every byte written so far has been read. */
  settled(): Promise<void> { return this.write(""); }

  /** The cursor stands after some text on its line: what a prompt leaves. */
  atPrompt(): boolean {
    const b = this.term.buffer.active;
    if (b.cursorX === 0) return false;
    return (b.getLine(b.baseY + b.cursorY)?.translateToString(true) ?? "").trim() !== "";
  }

  /** The normal screen and its scrollback as plain text, with the blank tail cut. */
  text(): string {
    const b = this.term.buffer.normal;
    const lines: string[] = [];
    for (let i = 0; i < b.length; i++) {
      const line = b.getLine(i);
      if (!line) continue;
      const s = line.translateToString(true);
      // A line the terminal wrapped is one line the program wrote.
      if (line.isWrapped && lines.length) lines[lines.length - 1] += s;
      else lines.push(s);
    }
    while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
    return lines.join("\n");
  }
}

/**
 * `text` cut to `max` characters from the head, at a line, and how many lines
 * went. The tail is what a reader ran the command to see: the failure is at
 * the end of a build, not at the start.
 */
export function capOutput(text: string, max = SHELL_OUTPUT_CHARS): { output: string; cutLines: number } {
  if (text.length <= max) return { output: text, cutLines: 0 };
  const lines = text.split("\n");
  let size = text.length;
  let cut = 0;
  while (cut < lines.length - 1 && size > max) size -= lines[cut++]!.length + 1;
  let output = lines.slice(cut).join("\n");
  // One line longer than the cap is still cut, at its head.
  if (output.length > max) output = output.slice(output.length - max);
  return { output, cutLines: cut };
}

/** The prefix of the message covey sends the agent, so a model can tell it from the reader's words. */
export const SHELL_PREFIX = "covey shell:";

/**
 * What the agent is told when a `!` command ends.
 *
 * Only what the program showed. What the reader typed reaches the agent only
 * where the terminal showed it: an answer at a `[y/N]` prompt, yes; a
 * password, which the terminal hides, no. A program that drew its own screen
 * sends no output at all, because it may have drawn the keys: a login form, a
 * pasted token.
 */
export function shellTurnText(item: Pick<ShellRunItem, "command" | "cwd" | "exitCode" | "signal" | "drew" | "output" | "cutLines">): string {
  const lines = [
    `${SHELL_PREFIX} the reader ran a command in this thread's directory, from the composer. It ran in a terminal of its own and not through you.`,
    "",
    "```sh",
    `$ ${item.command}`,
    "```",
    "",
  ];
  if (item.drew) {
    lines.push("It was a full-screen program, so covey kept none of what it showed.");
  } else if (!item.output) {
    lines.push("It printed nothing.");
  } else {
    if (item.cutLines) lines.push(`The first ${item.cutLines} lines are cut. The output:`);
    else lines.push("The output:");
    const fence = fenceFor(item.output);
    lines.push("", fence, item.output, fence);
  }
  lines.push("", exitSentence(item.exitCode, item.signal));
  return lines.join("\n");
}

function exitSentence(code: number | null, signal: string | null): string {
  if (signal === HANG_UP) return "The reader closed it before it finished.";
  if (signal) return `It was ended by ${signal}.`;
  return code === null ? "It ended." : `It exited with ${code}.`;
}

/** A fence longer than any run of backticks in the text, so the text cannot close it. */
function fenceFor(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

/** What the daemon does with a run's item and its stream. The engine is the one host. */
export interface ShellHost {
  persist(item: ShellRunItem): void;
  emit(terminalId: string, threadId: string, ev: TerminalEvent): void;
  /** The command ended. `quiet` is a thread that went away, whose agent hears nothing. */
  ended(item: ShellRunItem, quiet: boolean): void;
}

/**
 * One `!` command and its item: the pty, the screen, and the rules that turn
 * the pty's modes into `panel` and `drew`.
 */
export class ShellRun {
  readonly proc: PtyProcess;
  /** The stream's id. The item drops it when the command ends; this keeps it. */
  readonly terminalId: string;
  item: ShellRunItem;
  /** The thread went away; nobody is left to tell. */
  quiet = false;
  private screen: Screen;
  private flushTimer: NodeJS.Timeout | null = null;
  private stallTimer: NodeJS.Timeout | null = null;
  /** The daemon is going: nothing this run does may reach the host again. */
  private detached = false;

  constructor(item: ShellRunItem, o: { cols: number; rows: number; env?: NodeJS.ProcessEnv; python?: string | null }, private host: ShellHost) {
    this.item = item;
    this.terminalId = item.terminalId!;
    this.proc = new PtyProcess({ command: item.command, cwd: item.cwd, cols: o.cols, rows: o.rows, env: o.env, python: o.python }, {
      onOutput: (data) => this.output(data),
      onMode: (mode) => this.mode(mode),
      onExit: (code, signal) => void this.exit(code, signal),
    });
    this.screen = new Screen(o.cols, o.rows, { pipes: !this.proc.pty });
  }

  /** Stop writing to the host. The daemon is stopping, and its database with it. */
  detach() {
    this.detached = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.stallTimer) clearTimeout(this.stallTimer);
  }

  /** Resize the pty, and tell every client that shows it. A size it already has changes nothing. */
  resize(cols: number, rows: number) {
    if (cols === this.proc.cols && rows === this.proc.rows) return;
    this.proc.resize(cols, rows);
    this.screen.resize(cols, rows);
    this.host.emit(this.terminalId, this.item.threadId, { kind: "resize", cols, rows });
  }

  private output(data: string) {
    if (this.detached) return;
    this.host.emit(this.terminalId, this.item.threadId, { kind: "output", data });
    void this.screen.write(data).then(() => {
      if (this.screen.usedAlternate) this.update({ drew: true, panel: true });
    });
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), OUTPUT_FLUSH_MS);
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (!this.proc.ended && !this.item.panel && this.screen.atPrompt()) this.update({ panel: true });
    }, PROMPT_STALL_MS);
  }

  /**
   * `raw` is a program that reads each key and draws its own screen. `noecho`
   * is a password prompt: the panel opens so the reader can answer it, and
   * the output is still kept, because the terminal showed none of the answer.
   */
  private mode(mode: PtyMode) {
    if (mode === "raw") this.update({ drew: true, panel: true });
    else if (mode === "noecho") this.update({ panel: true });
  }

  private update(patch: Partial<ShellRunItem>) {
    if (this.detached) return;
    const next = { ...this.item, ...patch };
    if (next.drew) next.output = null;
    if (next.panel === this.item.panel && next.drew === this.item.drew && next.output === this.item.output) return;
    this.item = next;
    this.host.persist(this.item);
  }

  /** The tail of the output into the item, so every client paints it as it runs. */
  private flush() {
    this.flushTimer = null;
    if (this.item.drew || this.proc.ended) return;
    const { output, cutLines } = capOutput(this.screen.text());
    this.item = { ...this.item, output, ...(cutLines ? { cutLines } : {}) };
    this.host.persist(this.item);
  }

  private async exit(code: number | null, signal: string | null) {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.stallTimer) clearTimeout(this.stallTimer);
    await this.screen.settled();
    if (this.detached) return;
    const drew = this.item.drew || this.screen.usedAlternate;
    const { output, cutLines } = drew ? { output: null, cutLines: 0 } : capOutput(this.screen.text());
    this.item = {
      ...this.item, status: "done", exitCode: code, signal, terminalId: null, drew, output,
      ...(cutLines ? { cutLines } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.host.emit(this.terminalId, this.item.threadId, { kind: "exit", code, signal });
    this.host.persist(this.item);
    this.host.ended(this.item, this.quiet);
  }
}
