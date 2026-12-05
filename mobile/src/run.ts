/**
 * The `!` command whose screen holds the open conversation (#253).
 *
 * A command that only prints, such as `!ls`, needs none of this: its text
 * comes in the `shell` item and the transcript paints it. A command that takes
 * the panel — `claude /login` from the first run (#252), a password prompt —
 * draws a screen, so the conversation shows that screen (`RunView`) in place
 * of the transcript, with a key bar, a line to paste into, and the links on
 * the screen as buttons. On a phone a login is exactly those three things: a
 * menu walked with the arrows, an address to open, and a code to paste back.
 *
 * This holds the screen for the store. It attaches with `shell.attach`
 * whichever client started the command, so a command started from the
 * terminal shows here too, and a socket that comes back attaches again.
 */
import { RunAttach, RunSizing, liveShellRun, pasteData, terminalLinks, type MachineClient } from "@covey/client";
import type { ShellRunItem, TerminalEvent, TimelineItem } from "@covey/protocol";
import { loadScreen, type ScreenLoad } from "./screenLoader";
import type { PhoneScreen } from "./termScreen";

/** The font the screen is painted in. A cell of `monospace` is 0.6 of it wide. */
export const RUN_FONT = 11;
export const RUN_CELL = { w: RUN_FONT * 0.6, h: Math.ceil(RUN_FONT * 1.3) };

export interface LiveRun {
  machine: string;
  threadId: string;
  item: ShellRunItem;
  gate: RunAttach;
  /** Null until `shell.attach` answers. */
  screen: PhoneScreen | null;
  /** Moves whenever the screen does; the view reads the screen again when it moves. */
  gen: number;
  links: string[];
  /** Why the screen could not be made, when it could not. The rest of the app goes on. */
  error?: string;
}

export class RunHolder {
  live: LiveRun | null = null;
  /** The commands the reader put away, by terminal id. The block in the transcript brings one back. */
  private away = new Set<string>();
  /** The size the screen has on this device, from the last layout. */
  size = { cols: 40, rows: 20 };
  /** Which commands this device sets the size of: the ones it started, or typed into last. */
  private sizing = new RunSizing();

  constructor(
    private clientFor: (machine: string) => MachineClient | undefined,
    private schedule: () => void,
    private fail: (e: unknown) => void,
    /** The terminal screen is loaded here and not at the top of the module; a test passes its own. */
    private screens: () => ScreenLoad = () => loadScreen(),
  ) {}

  /** Called before every frame: hold the command the open conversation runs, or nothing. */
  sync(view: { machine: string; threadId: string; items: Map<string, TimelineItem> } | null) {
    const item = view ? liveShellRun(view.items.values()) : null;
    // A command put away matters only while it runs, so the set never outlives it.
    if (!item) this.away.clear();
    const want = item && view && !this.away.has(item.terminalId!) ? item : null;
    const live = this.live;
    if (live && (!want || want.terminalId !== live.item.terminalId || view!.machine !== live.machine)) this.live = null;
    if (want && !this.live) this.open(view!.machine, view!.threadId, want);
    else if (want && this.live) this.live.item = want;
  }

  /** A socket came back with no subscription to the stream. Attach again. */
  reconnected(machine: string) {
    const live = this.live;
    if (live?.machine !== machine) return;
    this.open(machine, live.threadId, live.item);
  }

  /** This device started a command, at the size it sent. */
  started(terminalId: string, size: { cols: number; rows: number }) {
    this.sizing.started(terminalId, size);
  }

  /** A `terminal` push from any machine. */
  event(terminalId: string, ev: TerminalEvent) {
    const live = this.live;
    if (!live) return;
    const data = live.gate.output(terminalId, ev);
    if (data !== null) live.screen?.write(data, () => this.moved(live));
    // The pty changed size, from this device or another client: paint at its size.
    const size = live.gate.size(terminalId, ev);
    if (size && live.screen) {
      this.sizing.resized(terminalId, size);
      live.screen.resize(size.cols, size.rows);
      this.moved(live);
    }
  }

  hide() {
    if (!this.live) return;
    this.away.add(this.live.item.terminalId!);
    this.live = null;
    this.schedule();
  }

  show(terminalId: string) {
    this.away.delete(terminalId);
    this.schedule();
  }

  /** Keys, as a terminal would send them. */
  input(data: string) {
    const live = this.live;
    const client = live && this.clientFor(live.machine);
    if (!live || !client || !data) return;
    this.claimSize(live);
    client.rpc("terminal.input", { terminalId: live.item.terminalId!, data }).catch(this.fail);
  }

  /** The line under the screen: its text as a paste, then enter as a key of its own. */
  async sendLine(text: string) {
    const live = this.live;
    const client = live && this.clientFor(live.machine);
    if (!live || !client) return;
    const terminalId = live.item.terminalId!;
    this.claimSize(live);
    try {
      const data = pasteData(text, live.screen?.bracketed ?? false);
      if (data) await client.rpc("terminal.input", { terminalId, data });
      await client.rpc("terminal.input", { terminalId, data: "\r" });
    } catch (e) { this.fail(e); }
  }

  /** The screen's layout, in cells. Only a device that holds the command's size passes it on. */
  setSize(cols: number, rows: number) {
    if (cols === this.size.cols && rows === this.size.rows) return;
    this.size = { cols, rows };
    const live = this.live;
    if (live?.screen) this.sendSize(live, this.sizing.layout(live.item.terminalId!, this.size));
  }

  /** The reader typed here, so this device is the screen they use: it takes the size. */
  private claimSize(live: LiveRun) {
    this.sendSize(live, this.sizing.typed(live.item.terminalId!, this.size));
  }

  /** Ask the daemon for a size. The screen follows when its `resize` comes back. */
  private sendSize(live: LiveRun, size: { cols: number; rows: number } | null) {
    if (!size) return;
    this.clientFor(live.machine)?.rpc("terminal.resize", { terminalId: live.item.terminalId!, ...size }).catch(() => { /* it ended, and says so itself */ });
  }

  private open(machine: string, threadId: string, item: ShellRunItem) {
    const live: LiveRun = { machine, threadId, item, gate: new RunAttach(item.terminalId!), screen: null, gen: 0, links: [] };
    this.live = live;
    void this.attach(live);
  }

  private async attach(live: LiveRun) {
    const client = this.clientFor(live.machine);
    if (!client) return;
    try {
      const a = await client.rpc("shell.attach", { terminalId: live.item.terminalId! });
      if (this.live !== live) return;
      live.gate.attached(a.scrollback);
      this.sizing.attached(live.item.terminalId!, { cols: a.cols, rows: a.rows });
      // The screen is the pty's size, and the scrollback is drawn for it. Only
      // once it is parsed may a device that holds the size ask for its own.
      const loaded = this.screens();
      if (!loaded.ok) {
        live.error = loaded.error;
        this.schedule();
        return;
      }
      const screen = new loaded.PhoneScreen(a.cols, a.rows);
      screen.write(a.scrollback, () => {
        this.moved(live);
        if (this.live === live) this.sendSize(live, this.sizing.layout(live.item.terminalId!, this.size));
      });
      live.screen = screen;
      this.schedule();
    } catch (e) {
      // The command ended in between: its item says how, and the next frame lets go.
      if (this.live === live && !/ended/.test((e as Error).message)) this.fail(e);
    }
  }

  private moved(live: LiveRun) {
    if (this.live !== live || !live.screen) return;
    live.gen++;
    live.links = terminalLinks(live.screen.text(), live.screen.cols, live.gate.stream);
    this.schedule();
  }
}
