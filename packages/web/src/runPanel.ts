/**
 * The screen of a `!` command, on the page (#253).
 *
 * A command that only prints needs none of this: its text comes in the
 * `shell` item, and the transcript paints the item. A command that takes the
 * panel — `claude /login`, a password prompt, `vim` — draws a screen, so the
 * page shows a real terminal in place of the transcript: xterm.js, through the
 * import map, loaded the first time a command needs it. Under the screen are
 * the three things a phone has no other way to do: the keys it has no key
 * for, a line to paste into, and the links on the screen as buttons, because
 * a login is an address to open and a code to paste back.
 *
 * The panel attaches with `shell.attach` whichever client started the
 * command, so a command started from the terminal client shows here too, and
 * a page that reconnects attaches again.
 */
import type { Terminal } from "@xterm/xterm";
import { RUN_KEYS, RunAttach, RunSizing, liveShellRun, pasteData, terminalLinks, type MachineClient } from "@covey/client";
import type { ShellRunItem, TerminalEvent } from "@covey/protocol";
import { clear, h } from "./dom.js";
import type { State } from "./state.js";

const FONT_SIZE = 13;
const FONT_FAMILY = "ui-monospace, SFMono-Regular, Menlo, monospace";
/** A resize is a drag or a keyboard that opens; tell the daemon once it stops. */
const RESIZE_DELAY_MS = 150;
/** What the head, the links, the keys and the line take from the transcript's height, about. */
const RUN_CHROME_PX = 150;

interface Live {
  machine: string;
  threadId: string;
  item: ShellRunItem;
  gate: RunAttach;
  term: Terminal | null;
  /** What the link bar shows, so a write that changes no link leaves it alone. */
  links: string;
}

export class RunPanel {
  private live: Live | null = null;
  /** The commands the reader put away, by terminal id. The block in the transcript brings one back. */
  private away = new Set<string>();
  private host: HTMLElement;
  private title: HTMLElement;
  private linkBar: HTMLElement;
  private line: HTMLInputElement;
  private resizeTimer = 0;
  /** Which commands this page sets the size of: the ones it started, or typed into last. */
  private sizing = new RunSizing();
  private linkTimer = 0;

  constructor(
    private slot: HTMLElement,
    private screen: HTMLElement,
    private clientFor: (machine: string) => MachineClient | undefined,
    private fail: (e: Error) => void,
  ) {
    this.title = h("span", { class: "run-title" });
    this.host = h("div", { class: "run-screen" });
    this.linkBar = h("div", { class: "run-links" });
    this.line = h("input", { class: "run-line", type: "text", placeholder: "Type or paste, then send", autocapitalize: "off", autocomplete: "off", spellcheck: "false", enterkeyhint: "send" });
    this.line.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); void this.sendLine(); } });
    const keys = h("div", { class: "run-keys" }, ...RUN_KEYS.map((k) =>
      h("button", { type: "button", "aria-label": k.name, onmousedown: (ev) => ev.preventDefault(), onclick: () => this.input(k.data) }, k.label)));
    slot.append(
      h("div", { class: "run-head" }, this.title, h("button", { type: "button", class: "run-hide", onclick: () => this.hide() }, "Transcript")),
      this.host, this.linkBar, keys,
      h("div", { class: "run-input" }, this.line, h("button", { type: "button", class: "primary", onclick: () => void this.sendLine() }, "Send")),
    );
    new ResizeObserver(() => this.scheduleResize()).observe(this.host);
  }

  /**
   * The screen a command started from this page gets, measured on the
   * transcript it will take the place of.
   */
  sizeFor(el: HTMLElement, chrome = RUN_CHROME_PX): { cols: number; rows: number } {
    const cell = cellSize();
    const r = el.getBoundingClientRect();
    return { cols: Math.max(20, Math.floor((r.width - 8) / cell.w)), rows: Math.max(4, Math.floor((r.height - chrome) / cell.h)) };
  }

  /** Called after every paint: show the command the open thread runs, or nothing. */
  sync(s: State) {
    const v = s.view;
    const item = v ? liveShellRun(v.items.values()) : null;
    // A command put away matters only while it runs, so the set never outlives it.
    if (!item) this.away.clear();
    const want = item && v && !this.away.has(item.terminalId!) ? { machine: v.machine, threadId: v.threadId, item } : null;
    if (this.live && (!want || want.item.terminalId !== this.live.item.terminalId || want.machine !== this.live.machine)) this.close();
    if (want && !this.live) this.open(want.machine, want.threadId, want.item);
    if (this.live && want) this.live.item = want.item;
    this.screen.classList.toggle("running", !!this.live);
    this.slot.classList.toggle("hidden", !this.live);
  }

  /** This page started a command, at `size`, so it sets that command's size. */
  started(terminalId: string, size: { cols: number; rows: number }) {
    this.sizing.started(terminalId, size);
  }

  /** Bring a command back that the reader put away. */
  show(terminalId: string) {
    this.away.delete(terminalId);
  }

  /** A `terminal` push from any machine. */
  event(terminalId: string, ev: TerminalEvent) {
    const live = this.live;
    if (!live) return;
    const data = live.gate.output(terminalId, ev);
    if (data !== null) live.term?.write(data, () => this.scheduleLinks());
    // The pty changed size, from this page or another client: paint at its size.
    const size = live.gate.size(terminalId, ev);
    if (size) {
      this.sizing.resized(terminalId, size);
      live.term?.resize(size.cols, size.rows);
      this.scheduleLinks();
    }
  }

  /**
   * A socket came back. The new socket holds no subscription to the stream,
   * so the screen would freeze where the old one stopped: attach again.
   */
  reconnected(machine: string) {
    if (this.live?.machine !== machine) return;
    const { threadId, item } = this.live;
    this.close();
    this.open(machine, threadId, item);
  }

  private hide() {
    if (!this.live) return;
    this.away.add(this.live.item.terminalId!);
    this.close();
    this.screen.classList.remove("running");
    this.slot.classList.add("hidden");
  }

  private open(machine: string, threadId: string, item: ShellRunItem) {
    const live: Live = { machine, threadId, item, gate: new RunAttach(item.terminalId!), term: null, links: "" };
    this.live = live;
    this.title.textContent = `$ ${item.command}`;
    clear(this.linkBar);
    this.line.value = "";
    void this.attach(live);
  }

  private close() {
    this.live?.term?.dispose();
    this.live = null;
    clear(this.host);
  }

  private async attach(live: Live) {
    const client = this.clientFor(live.machine);
    if (!client) return;
    let Terminal: typeof import("@xterm/xterm").Terminal;
    try {
      ({ Terminal } = await loadXterm());
    } catch (e) {
      // No terminal to show the screen in: give the reader the transcript back
      // rather than a blank panel, and say why. The block brings it back.
      if (this.live !== live) return;
      this.hide();
      this.fail(new Error(`the terminal did not load: ${(e as Error).message}`));
      return;
    }
    try {
      if (this.live !== live) return;
      const size = this.sizeFor(this.host, 0);
      const term = new Terminal({ cols: size.cols, rows: size.rows, fontSize: FONT_SIZE, fontFamily: FONT_FAMILY, scrollback: 1000, theme: { background: "#1b1b1b" } });
      term.open(this.host);
      term.onData((data) => this.input(data));
      live.term = term;
      const a = await client.rpc("shell.attach", { terminalId: live.item.terminalId! });
      if (this.live !== live) return;
      live.gate.attached(a.scrollback);
      this.sizing.attached(live.item.terminalId!, { cols: a.cols, rows: a.rows });
      // The screen is the pty's size, and the scrollback is drawn for it.
      // Only once xterm has parsed it may the page that holds the size ask
      // for its own: a resize before the parse would parse it at the new size.
      term.resize(a.cols, a.rows);
      term.write(a.scrollback, () => { this.scheduleLinks(); this.resizeNow(); });
    } catch (e) {
      // The command ended in between: its item says how, and the next paint closes this.
      if (this.live === live && !/ended/.test((e as Error).message)) this.fail(e as Error);
    }
  }

  private input(data: string) {
    const live = this.live;
    const client = live && this.clientFor(live.machine);
    if (!live || !client || !data) return;
    this.claimSize();
    client.rpc("terminal.input", { terminalId: live.item.terminalId!, data }).catch((e: Error) => this.fail(e));
  }

  /** The reader typed here, so this page is the screen they use: it takes the size. */
  private claimSize() {
    const live = this.live;
    if (live?.term && this.host.clientWidth > 0) this.sendSize(this.sizing.typed(live.item.terminalId!, this.sizeFor(this.host, 0)));
  }

  /** Ask the daemon for a size. The screen follows when its `resize` comes back. */
  private sendSize(size: { cols: number; rows: number } | null) {
    const live = this.live;
    const client = live && this.clientFor(live.machine);
    if (!size || !live || !client) return;
    client.rpc("terminal.resize", { terminalId: live.item.terminalId!, ...size }).catch(() => { /* it ended, and says so itself */ });
  }

  /** The line under the screen: its text as a paste, then enter as a key of its own. */
  private async sendLine() {
    const live = this.live;
    const client = live && this.clientFor(live.machine);
    if (!live || !client) return;
    const text = this.line.value;
    this.line.value = "";
    this.claimSize();
    try {
      const data = pasteData(text, live.term?.modes.bracketedPasteMode ?? false);
      if (data) await client.rpc("terminal.input", { terminalId: live.item.terminalId!, data });
      await client.rpc("terminal.input", { terminalId: live.item.terminalId!, data: "\r" });
    } catch (e) { this.fail(e as Error); }
  }

  private scheduleResize() {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => this.resizeNow(), RESIZE_DELAY_MS);
  }

  /** The panel changed size. Only a page that holds the command's size passes it on. */
  private resizeNow() {
    const live = this.live;
    if (!live?.term || this.host.clientWidth === 0) return;
    this.sendSize(this.sizing.layout(live.item.terminalId!, this.sizeFor(this.host, 0)));
  }

  /** Read the links again, at most a few times a second: a program redraws often. */
  private scheduleLinks() {
    if (this.linkTimer) return;
    this.linkTimer = window.setTimeout(() => { this.linkTimer = 0; this.paintLinks(); }, 200);
  }

  private paintLinks() {
    const live = this.live;
    const term = live?.term;
    if (!live || !term) return;
    const b = term.buffer.active;
    const rows: string[] = [];
    for (let y = 0; y < term.rows; y++) rows.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
    const links = terminalLinks(rows, term.cols, live.gate.stream);
    const key = links.join("\n");
    if (key === live.links) return;
    live.links = key;
    clear(this.linkBar);
    for (const url of links) this.linkBar.append(h("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: "run-link" }, url));
  }
}

let xterm: Promise<typeof import("@xterm/xterm")> | null = null;

/** xterm.js and its style sheet, once, the first time a command takes the panel. */
function loadXterm(): Promise<typeof import("@xterm/xterm")> {
  if (!xterm) {
    document.head.append(h("link", { rel: "stylesheet", href: "/lib/xterm/css/xterm.css" }));
    xterm = import("@xterm/xterm");
    xterm.catch(() => { xterm = null; });
  }
  return xterm;
}

let cell: { w: number; h: number } | null = null;

/** The size of one cell of the screen, measured once on a line of the same font. */
function cellSize(): { w: number; h: number } {
  if (cell) return cell;
  const probe = h("span", { style: `position:absolute;visibility:hidden;white-space:pre;font-family:${FONT_FAMILY};font-size:${FONT_SIZE}px;line-height:normal` }, "W".repeat(40));
  document.body.append(probe);
  const r = probe.getBoundingClientRect();
  probe.remove();
  cell = r.width > 0 ? { w: r.width / 40, h: Math.ceil(r.height) } : { w: FONT_SIZE * 0.6, h: Math.ceil(FONT_SIZE * 1.2) };
  return cell;
}
