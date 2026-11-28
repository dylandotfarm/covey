/**
 * A paste where a bare letter is a command, driven through the real component.
 *
 * A dropped file arrives as a paste of its path, and Ink hands a paste to
 * `useInput` as one string, as it hands a batch of fast keys. The sidebar
 * replayed the string key by key, so a path with an `n` in it made a thread
 * and a path with an `x` in it archived one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
process.env.COVEY_CONFIG = mkdtempSync(join(tmpdir(), "covey-tui-sidebar-paste-"));

import React from "react";
import { render } from "ink";
import type { Project, Thread, TimelineItem } from "@covey/protocol";
import { Store, type MachineState } from "./store.js";
import { App } from "./components/App.js";
import { isPasteChunk } from "./editor.js";

const UP = "ws://pi:3790";
/** A path with every sidebar letter that changes something: n, x, d, e, g. */
const DROP = "/tmp/next-index-design.png";

const project = (): Project => ({
  id: "p", title: "pi project", workspaceRoot: "/w", repositoryIdentity: null, defaultModel: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
} as unknown as Project);

const thread = (id: string, title: string): Thread => ({
  id, projectId: "p", title, provider: "claude", sessionId: id, model: null, permissionMode: "default",
  modeChosen: false, status: "idle", pendingApprovals: 0, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:10Z",
  archivedAt: null, movedTo: null,
} as unknown as Thread);

const approval = (): TimelineItem => ({
  id: "a1", threadId: "open", turnId: null, seq: 1, createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z", kind: "approval", status: "pending", requestId: "r1",
  toolUseId: null, toolName: "Bash", input: {}, summary: "rm -rf build", suggestions: [], decidedAt: null,
} as unknown as TimelineItem);

function seeded(focus: "sidebar" | "composer", items: TimelineItem[] = []) {
  const store = new Store([]);
  const open = thread("open", "ZZ open thread");
  store.state = {
    ...store.state,
    focus,
    machines: new Map([[UP, {
      key: UP, saved: { name: "pi", url: UP }, conn: "connected", error: null, info: { name: "pi" },
      projects: new Map([["p", project()]]),
      threads: new Map([["open", open]]),
      runs: new Map(), update: null, restarting: false,
    } as unknown as MachineState]]),
    order: [UP],
    view: {
      machine: UP, threadId: "open", thread: open,
      items: new Map(items.map((i) => [i.id, i])),
      loading: false, error: null, hasMore: false, loadingOlder: false, seq: items.length,
    },
  } as unknown as Store["state"];
  // Every act a stray letter could start, recorded and never sent.
  const acts: string[] = [];
  (store as any).threadCommand = async (cmd: { type: string }) => { acts.push(cmd.type); };
  (store as any).createThread = async () => { acts.push("create"); };
  (store as any).respondApproval = async (b: string) => { acts.push(`approval ${b}`); };
  (store as any).toggleDiff = async () => { acts.push("diff"); };
  return { store, acts };
}

async function mount(store: Store) {
  const stdin: any = new PassThrough();
  stdin.isTTY = true; stdin.setRawMode = () => stdin; stdin.ref = () => stdin; stdin.unref = () => stdin;
  const chunks: string[] = [];
  const stdout: any = new PassThrough();
  stdout.isTTY = true; stdout.columns = 120; stdout.rows = 30;
  stdout.on("data", (c: Buffer) => chunks.push(c.toString()));
  const app = render(React.createElement(App, { store }), {
    stdin, stdout, patchConsole: false, exitOnCtrlC: false, interactive: true,
  });
  await new Promise((r) => setTimeout(r, 200));
  const type = async (s: string) => { stdin.write(s); await new Promise((r) => setTimeout(r, 150)); };
  const frame = () => chunks.join("").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  return { type, frame, unmount: () => app.unmount() };
}

test("a paste is three different characters, and a held key is one", () => {
  assert.equal(isPasteChunk(DROP), true);
  assert.equal(isPasteChunk("jjjj"), false, "a held j moves the cursor four rows");
  assert.equal(isPasteChunk("j\r"), false, "two keys inside one paint are two keys");
  assert.equal(isPasteChunk("abc"), true);
});

test("a path dropped on the sidebar goes to the composer and runs no command", async () => {
  const { store, acts } = seeded("sidebar");
  const { type, frame, unmount } = await mount(store);
  try {
    await type(DROP);
    assert.deepEqual(acts, [], "no letter of the path was read as a key");
    assert.equal(store.getState().focus, "composer", "the paste moved the focus to where it went");
    assert.ok(frame().includes(DROP), "and the path stands in the composer");
  } finally { unmount(); }
});

test("a paste while an approval waits answers nothing", async () => {
  const { store, acts } = seeded("composer", [approval()]);
  const { type, unmount } = await mount(store);
  try {
    await type("/tmp/yes-all-now.png");
    assert.deepEqual(acts, [], "the y, the a and the n in the path left the approval alone");
    assert.match(store.getState().notice?.text ?? "", /did not use the paste/);
    await type("y");
    assert.deepEqual(acts, ["approval allow"], "and a y the reader presses still answers it");
  } finally { unmount(); }
});
