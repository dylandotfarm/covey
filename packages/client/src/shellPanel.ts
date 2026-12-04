import type { ShellRunItem, TerminalEvent, TimelineItem } from "@covey/protocol";
import { shellEnd } from "./commands.js";

/**
 * The rules every client keeps for the screen of a `!` command (#253).
 *
 * The daemon runs the command in a pty and streams its bytes as `terminal`
 * pushes. A command that only prints, such as `!ls`, needs none of this: its
 * text arrives in the `shell` item, and every client paints the item. A
 * command that takes the panel — `claude /login`, a password prompt, `vim` —
 * draws a screen, and a client must show that screen and send keys back.
 * The TUI, the page and the phone each paint the screen in their own way,
 * and these rules are the part they share.
 */

/**
 * The `!` command whose screen a client shows in place of the transcript, or
 * `null`.
 *
 * It is a command that still runs, that has a stream to attach to, and that
 * the daemon says needs the panel. A thread runs one command at a time, but a
 * transcript can hold an old item the daemon never closed, so the newest wins.
 */
export function liveShellRun(items: Iterable<TimelineItem>): ShellRunItem | null {
  let best: ShellRunItem | null = null;
  for (const it of items) {
    if (it.kind !== "shell" || it.status !== "running" || !it.terminalId || !it.panel) continue;
    if (!best || it.seq > best.seq) best = it;
  }
  return best;
}

/** What a `!` command says under its block: how it ended, or that it runs. */
export function shellStatus(item: ShellRunItem): string {
  return shellEnd(item) ?? (item.panel ? "running · waiting for an answer" : "running…");
}

/** One key on the bar under the screen, for a device with no such key. */
export interface RunKey {
  /** What the button says. */
  label: string;
  /** What the button says to a screen reader. */
  name: string;
  /** The bytes an xterm sends for the key. */
  data: string;
}

/**
 * The keys a phone has no way to type. A full-screen program reads them, and
 * a login flow is a menu walked with the arrows and taken with enter. ctrl+c
 * goes as the byte a terminal sends, so the pty decides what it means: a
 * signal to a program at a prompt, a key to a program that reads its own.
 */
export const RUN_KEYS: readonly RunKey[] = [
  { label: "⏎", name: "enter", data: "\r" },
  { label: "↑", name: "up", data: "\x1b[A" },
  { label: "↓", name: "down", data: "\x1b[B" },
  { label: "tab", name: "tab", data: "\t" },
  { label: "esc", name: "escape", data: "\x1b" },
  { label: "ctrl+c", name: "control c", data: "\x03" },
];

/**
 * The bytes for text the reader typed or pasted into the line under the
 * screen, without the enter that sends it.
 *
 * When the program asked for bracketed paste, the text goes inside the
 * markers, as a terminal sends a paste. A program such as Claude Code then
 * reads the text as one paste, and the enter that follows as a separate key.
 * Send the enter in a second write: a program that reads text and enter in
 * one chunk may take the enter as part of the paste.
 */
export function pasteData(text: string, bracketed: boolean): string {
  if (!text) return "";
  return bracketed ? `\x1b[200~${text}\x1b[201~` : text;
}

/** How many links the bar under the screen offers at most. */
export const MAX_RUN_LINKS = 4;

const URL_AT = /https?:\/\/[^\s<>"'`]+/g;
const URL_CONTINUES = /^[^\s<>"'`]+/;
/** Characters a URL rarely ends in, and a sentence often does. */
const TRAIL = /[.,;:!?)\]}'"]+$/;
const OSC8 = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

/**
 * The web addresses on a command's screen, newest last, at most
 * `MAX_RUN_LINKS`.
 *
 * A login flow shows the address to open, and on a phone that address is the
 * whole of the flow. A program built on Ink breaks a long address into rows
 * itself, with a cursor move and not with the terminal's own wrap, so no
 * emulator can join the rows. Thus a row that an address fills to the right
 * edge continues on the next row, when the next row holds nothing but the
 * rest of the address or is itself full to the edge. A next row such as
 * `Paste code here` is a sentence after an address that happened to end at
 * the edge, and it joins nothing.
 *
 * `rows` is the screen as text, one string per row. `stream` is what the
 * command wrote, for the hyperlinks (OSC 8) a program names that way; only the
 * newest of those count, because the stream holds screens that have gone.
 */
export function terminalLinks(rows: readonly string[], cols: number, stream = ""): string[] {
  const found: string[] = [];
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y]!.replace(/\s+$/, "");
    for (const m of row.matchAll(URL_AT)) {
      let url = m[0];
      let end = m.index! + url.length;
      let line = row;
      let next = y + 1;
      // The address runs to the edge, so the next row may hold the rest.
      while (end === line.length && line.length >= cols - 1 && next < rows.length) {
        const after = rows[next]!.replace(/\s+$/, "");
        const more = URL_CONTINUES.exec(after);
        if (!more || (more[0].length < after.length && after.length < cols - 1)) break;
        url += more[0];
        line = after;
        end = more[0].length;
        next++;
      }
      found.push(url.replace(TRAIL, ""));
    }
  }
  for (const m of stream.matchAll(OSC8)) {
    if (/^https?:\/\//.test(m[1]!)) found.push(m[1]!);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = found.length - 1; i >= 0 && out.length < MAX_RUN_LINKS; i--) {
    const url = found[i]!;
    if (url.length < 12 || seen.has(url)) continue;
    seen.add(url);
    out.unshift(url);
  }
  return out;
}

/** The most of a stream a client keeps to read hyperlinks from. */
export const LINK_STREAM_CHARS = 16 * 1024;

/**
 * One client's hold on the stream of one `!` command.
 *
 * A client attaches with `shell.attach`, which answers with what the command
 * wrote so far. A push that arrives before that answer is already inside it:
 * the daemon reads the scrollback and starts the new subscription in one
 * step, and a socket keeps its order. So the gate drops every event until
 * the answer is in, and a client never paints the same bytes twice.
 */
export class RunAttach {
  private open = false;
  /** The tail of what the command wrote, for `terminalLinks`. */
  stream = "";

  constructor(readonly terminalId: string) {}

  /** The answer to `shell.attach` is in: its scrollback is the screen so far. */
  attached(scrollback: string) {
    this.open = true;
    this.keep(scrollback);
  }

  /** The size an event gives the pty, or `null` for any other event and before the attach answered. */
  size(terminalId: string, ev: TerminalEvent): RunSize | null {
    if (terminalId !== this.terminalId || !this.open || ev.kind !== "resize") return null;
    return { cols: ev.cols, rows: ev.rows };
  }

  /**
   * The output an event carries, or `null` when there is nothing to paint:
   * another stream, an event before the attach answered, or no output.
   */
  output(terminalId: string, ev: TerminalEvent): string | null {
    if (terminalId !== this.terminalId || !this.open || ev.kind !== "output") return null;
    this.keep(ev.data);
    return ev.data;
  }

  private keep(data: string) {
    this.stream = (this.stream + data).slice(-LINK_STREAM_CHARS);
  }
}

export interface RunSize { cols: number; rows: number }

const sameSize = (a: RunSize, b: RunSize) => a.cols === b.cols && a.rows === b.rows;

/**
 * Which client sets the size of a `!` command's pty.
 *
 * A command has one pty and any number of clients: the TUI picks up a command
 * the phone started, and a page that reconnects attaches again. When every
 * client sent its own size, the last one won and every other client painted
 * output drawn for a different width — a menu wrapped into garbage, and an
 * address no longer joined. So one client holds the size, and every client
 * paints at the size the pty has, which the daemon says in a `resize` event.
 *
 * The client that started the command holds the size. A client that only
 * attached never sends one, so attaching, a reconnect and a resize of the
 * window are all silent. A reader who types into the command from another
 * client takes the size there, because that client is the screen they are
 * using now. A `resize` this client did not ask for means another client took
 * it, and this one lets go.
 */
export class RunSizing {
  private runs = new Map<string, SizeHold>();

  /** This client started the command, at `size`: it holds the size, and the pty has it. */
  started(terminalId: string, size: RunSize) {
    this.runs.set(terminalId, { holds: true, pty: size, pending: [] });
  }

  /** This client attached, and the pty has `size`. Attaching holds nothing. */
  attached(terminalId: string, size: RunSize) {
    const run = this.runs.get(terminalId);
    if (run) run.pty = size;
    else this.runs.set(terminalId, { holds: false, pty: size, pending: [] });
  }

  /** Whether this client sets the size of the command. */
  holds(terminalId: string): boolean {
    return this.runs.get(terminalId)?.holds ?? false;
  }

  /** The window changed: the size to send, or `null` when another client holds it or nothing changes. */
  layout(terminalId: string, size: RunSize): RunSize | null {
    const run = this.runs.get(terminalId);
    return run?.holds ? ask(run, size) : null;
  }

  /** The reader typed here: this client takes the size. The size to send, or `null` when the pty has it already. */
  typed(terminalId: string, size: RunSize): RunSize | null {
    let run = this.runs.get(terminalId);
    if (!run) { run = { holds: true, pty: null, pending: [] }; this.runs.set(terminalId, run); }
    run.holds = true;
    return ask(run, size);
  }

  /**
   * The daemon resized the pty. A size this client sent and has not heard
   * back is its own echo, and the sizes sent before it are past. Any other
   * size means another client holds the size now.
   */
  resized(terminalId: string, size: RunSize) {
    const run = this.runs.get(terminalId);
    if (!run) return;
    run.pty = size;
    const at = run.pending.findIndex((p) => sameSize(p, size));
    if (at >= 0) { run.pending.splice(0, at + 1); return; }
    run.holds = false;
    run.pending = [];
  }

  /** The command ended. */
  forget(terminalId: string) {
    this.runs.delete(terminalId);
  }
}

/**
 * One command's size as one client sees it. `pending` is every size this
 * client sent that the daemon has not echoed yet, oldest first: a window
 * dragged by its corner sends several before the first echo comes back.
 */
interface SizeHold {
  holds: boolean;
  /** The size the pty has, as far as this client has heard; null before it heard any. */
  pty: RunSize | null;
  pending: RunSize[];
}

/**
 * The size to send for `size`, or `null` when the pty will have it already.
 * The daemon sends no echo for a size the pty has, so such a size must never
 * wait in `pending`: nothing would ever take it out.
 */
function ask(run: SizeHold, size: RunSize): RunSize | null {
  const will = run.pending.at(-1) ?? run.pty;
  if (will && sameSize(will, size)) return null;
  run.pending.push(size);
  return size;
}
