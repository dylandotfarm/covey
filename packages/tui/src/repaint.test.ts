/**
 * A resize must leave the screen equal to the frame (#340).
 *
 * In macOS Terminal a reader saw the top rows two times after a resize, and
 * sometimes no top rows. `repaint.ts` holds the cause. This file holds the
 * screen, not the bytes: the bytes covey writes go into a real emulator, and
 * the emulator's rows must equal Ink's last frame.
 *
 * The emulator is `@xterm/headless` on its *normal* buffer, on purpose. There
 * it does what macOS Terminal does on a resize and the alternate buffer of
 * xterm.js does not: it reflows a line that is wider than the new width, and
 * it pulls rows down when the window gets taller. A terminal that leaves its
 * rows where they are cannot show the fault, which is why the replay in the
 * issue did not show it.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
process.env.COVEY_CONFIG = mkdtempSync(join(tmpdir(), "covey-tui-repaint-"));

import React from "react";
import { render } from "ink";
import xterm from "@xterm/headless";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { Store, type MachineState } from "./store.js";
import { App } from "./components/App.js";
import { inkOptions } from "./index.js";
import { HOME_AND_CLEAR, isInkRecord, loadInkInstances, repaintWholeOnResize, type InkInstances } from "./repaint.js";

const PI = "ws://pi:3790";
const AT = "2026-01-01T00:00:00Z";

const project: Project = {
  id: "p", title: "covey", workspaceRoot: "/src/covey", repositoryIdentity: null,
  defaultModel: null, createdAt: AT, updatedAt: AT,
};

const info: MachineInfo = {
  machineId: "m-pi", name: "pi", os: "linux", arch: "arm64", homeDir: "/home/pi",
  daemonVersion: "0.0.1", protocolVersion: 1,
  capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

function thread(id: string): Thread {
  return {
    id, projectId: "p", title: `${id} — a title long enough to reach the edge of the sidebar`,
    provider: "claude", sessionId: id, model: "claude-sonnet-4-5",
    permissionMode: "default", branch: "feature/a-branch", worktreePath: "/src/covey/.covey/worktrees/abcd1234",
    status: "idle", lastError: null, pendingApprovals: 0, queuedTurns: 0, latestTurn: null,
    lastMessageAt: AT, archivedAt: null, pinnedAt: null, movedTo: null, createdAt: AT, updatedAt: AT,
  } as Thread;
}

function store(): Store {
  const s = new Store([], {});
  const threads = new Map<string, Thread>();
  for (let i = 0; i < 8; i++) threads.set(`t${i}`, thread(`t${i}`));
  const m = {
    key: PI, saved: { name: "pi", url: PI }, conn: "connected", error: null, info,
    projects: new Map([[project.id, project]]), threads, runs: new Map(), update: null, restarting: false,
  } as unknown as MachineState;
  s.state.machines.set(PI, m);
  s.state.order.push(PI);
  s.state.expanded[`${PI}:${project.id}`] = true;
  s.state.focus = "sidebar";
  return s;
}

const SGR_OR_OSC = new RegExp("\u001b\\]8;;[^\u001b\u0007]*(?:\u001b\\\\|\u0007)|\u001b\\[[0-9;:?>=!]*[A-Za-z]", "g");
const plain = (line: string) => line.replace(SGR_OR_OSC, "").trimEnd();

/** A stdin Ink accepts as a terminal. */
function fakeStdin(): NodeJS.ReadStream {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  return Object.assign(stdin, { setRawMode: () => stdin, ref: () => stdin, unref: () => stdin }) as unknown as NodeJS.ReadStream;
}

/** A stdout Ink accepts as a terminal, with a size the case can change. */
function fakeStdout(cols: number, rows: number) {
  return Object.assign(new PassThrough(), { isTTY: true, columns: cols, rows });
}

/**
 * Mount the App on a stdout that feeds an emulator, and resize both together.
 *
 * `fix` says whether to add covey's resize handler before `render()`, as
 * `runTui` does. The case without it shows that this emulator can see the
 * fault at all; a model in which the old code passes would prove nothing.
 */
async function mount(instances: InkInstances, cols: number, rows: number, fix: boolean) {
  const term = new xterm.Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true, convertEol: true });
  const stdin = fakeStdin();
  const stdout = fakeStdout(cols, rows);
  let pending = Promise.resolve();
  stdout.on("data", (c: Buffer) => {
    const data = c.toString();
    pending = pending.then(() => new Promise<void>((r) => term.write(data, r)));
  });
  // `convertEol` is the tty driver's own `onlcr`: Ink writes `\n`, and the reader's
  // terminal is handed `\r\n`.
  // `runTui` homes the cursor on the alternate screen before the first frame.
  term.write("\u001b[H");
  const s = store();
  const off = fix ? repaintWholeOnResize(stdout, instances) : () => {};
  const app = render(React.createElement(App, { store: s }), {
    ...inkOptions(s), stdin, stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, interactive: true,
  });
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 300));
    await pending;
  };
  await settle();
  return {
    /**
     * The terminal changes its size and moves its own rows first, then tells
     * the program. `shift` is how far the rows move: down for a positive
     * number, as when a reflow joins rows above the cursor or a taller window
     * pulls rows down, and up for a negative one, as when a reflow splits a
     * row. The cursor stays where it was, as it does in a reflow.
     */
    async resize(c: number, r: number, shift = 0) {
      term.resize(c, r);
      if (shift !== 0) await new Promise<void>((done) => term.write(`\u001b[${Math.abs(shift)}${shift > 0 ? "T" : "S"}`, done));
      stdout.columns = c; stdout.rows = r;
      stdout.emit("resize");
      await settle();
    },
    /** What the emulator shows, one string per row. */
    screen(): string[] {
      const b = term.buffer.active;
      const out: string[] = [];
      for (let y = 0; y < term.rows; y++) out.push((b.getLine(b.viewportY + y)?.translateToString(true) ?? "").trimEnd());
      return out;
    },
    /** What Ink last wrote as a frame. */
    frame(): string[] {
      const ink = instances.get(stdout);
      assert.ok(isInkRecord(ink));
      return ink.lastOutput.split("\n").map(plain);
    },
    unmount() { off(); app.unmount(); term.dispose(); },
  };
}

const mounts: Array<{ unmount(): void }> = [];
after(() => { for (const m of mounts) m.unmount(); });

/**
 * The sizes of the report, and the moves a terminal can make with its rows.
 *
 * Each step is a size and a shift. Ink clears the screen with absolute moves
 * only when the frame gets taller or shorter than the window, so the steps
 * that keep the height are where its relative diff is all there is: a wider
 * window, and a narrower one, which Ink erases from the cursor upwards.
 */
const STEPS: ReadonlyArray<readonly [number, number, number]> = [
  [151, 50, 0], [157, 62, 0],
  [151, 62, -3], [157, 62, 3], [160, 62, 2], [157, 62, -2],
  [151, 50, 4], [157, 50, -4], [157, 62, 5],
];

async function walk(fix: boolean) {
  const instances = await loadInkInstances();
  const app = await mount(instances, 157, 62, fix);
  mounts.push(app);
  const wrong: string[] = [];
  for (const [c, r, shift] of STEPS) {
    await app.resize(c, r, shift);
    const screen = app.screen();
    const frame = app.frame();
    if (JSON.stringify(screen) !== JSON.stringify(frame)) wrong.push(`${c}x${r} shift ${shift}`);
    if (fix) assert.deepEqual(screen, frame, `the screen after the resize to ${c}x${r}, rows moved by ${shift}, is the frame`);
  }
  return wrong;
}

test("Ink still holds the record that covey empties on a resize", async () => {
  // An Ink upgrade that renames one of these fields makes the fix do nothing,
  // and in silence. This is where that is said.
  const instances = await loadInkInstances();
  const s = store();
  const stdout = fakeStdout(80, 24);
  const app = render(React.createElement(App, { store: s }), {
    ...inkOptions(s), stdin: fakeStdin(), stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, interactive: true,
  });
  try {
    assert.ok(isInkRecord(instances.get(stdout)), "Ink's instance has lastOutput, lastOutputToRender, lastOutputHeight and log.reset");
  } finally { app.unmount(); }
});

test("without covey's handler, a terminal that moves its lines leaves a screen that is not the frame", async () => {
  const wrong = await walk(false);
  assert.ok(wrong.length > 0, "the model shows the fault of #340, so the next case measures something");
});

test("with it, the screen is the frame after every resize, whatever the terminal did with its rows (#340)", async () => {
  await walk(true);
});

test("the clear is absolute and leaves the scrollback alone", () => {
  assert.equal(HOME_AND_CLEAR, "\u001b[H\u001b[2J");
});
