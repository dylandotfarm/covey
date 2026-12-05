/**
 * Panels in the terminal (#249), through the real component and a real frame.
 *
 * The three rows of the issue's panel — the time, the files in a folder and a
 * status dot — are painted at the top of the sidebar, a failing panel shows its
 * reason in the panel, a machine that is not the owner says where the panel
 * runs, and a click below the panel opens the row that was painted there: the
 * painted lines and the hit test are one array.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
process.env.COVEY_CONFIG = mkdtempSync(join(tmpdir(), "covey-tui-panel-"));

import React from "react";
import { render } from "ink";
import type { PanelView, Project, Thread } from "@covey/protocol";
import { panelBoxes, panelPlain } from "@covey/client";
import { Store, type MachineState } from "./store.js";
import { App } from "./components/App.js";
import { machinePanels, panelCells } from "./panelRows.js";

const UP = "ws://pi:3790";
const OTHER = "ws://laptop:3790";

const project = (id: string, title: string): Project => ({
  id, title, workspaceRoot: "/w", repositoryIdentity: null, defaultModel: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
} as unknown as Project);
const thread = (id: string, projectId: string, title: string): Thread => ({
  id, projectId, title, provider: "claude", sessionId: id, model: null, permissionMode: "default",
  modeChosen: false, status: "idle", pendingApprovals: 0, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:10Z",
  archivedAt: null, movedTo: null,
} as unknown as Thread);

const view = (over: Partial<PanelView> = {}): PanelView => ({
  extension: "files", id: "files", place: "sidebar", title: "Folder", scope: { kind: "covey" }, fleet: null,
  owner: { id: "pi", name: "pi" }, runsHere: true, state: "ok", every: "1h",
  rows: [
    { kind: "text", label: "time", text: "10:00:00" },
    { kind: "text", label: "files", text: "3" },
    { kind: "status", label: "folder", text: "has files", tone: "ok" },
  ],
  ...over,
});

function machine(key: string, name: string, panels: PanelView[], conn: MachineState["conn"] = "connected"): MachineState {
  return {
    key, saved: { name, url: key }, conn, error: null, info: conn === "connected" ? ({ name, machineId: name, settings: {} } as unknown as MachineState["info"]) : null,
    projects: new Map([["p", project("p", `${name} project`)]]),
    threads: new Map([["t", thread("t", "p", `${name} thread`)]]),
    runs: new Map(), update: null, claudeInstall: null, restarting: false, panels,
  } as unknown as MachineState;
}

async function paint(store: Store) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const chunks: string[] = [];
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 30 });
  stdout.on("data", (c: Buffer) => chunks.push(c.toString()));
  const app = render(React.createElement(App, { store }), { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false, exitOnCtrlC: false, interactive: true });
  await new Promise((r) => setTimeout(r, 200));
  const frame = chunks.join("").replace(/\x1b\]8;;[^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  /** The sidebar line at a terminal row, 1-based. */
  const side = (row: number) => (frame[row - 1] ?? "").slice(0, 33);
  const rowOf = (text: string) => { const at = frame.findIndex((l) => l.slice(0, 33).includes(text)); assert.ok(at >= 0, `"${text}" was never painted — the frame was:\n${frame.join("\n")}`); return at + 1; };
  const click = async (row: number) => {
    stdin.write(`\x1b[<0;12;${row}M`); await new Promise((r) => setTimeout(r, 40));
    stdin.write(`\x1b[<0;12;${row}m`); await new Promise((r) => setTimeout(r, 120));
  };
  /** Every line written so far, escapes taken off: the whole of what the terminal was told. */
  const latest = () => chunks.join("").replace(/\x1b\]8;;[^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  return { frame, side, rowOf, click, latest, unmount: () => app.unmount() };
}

function storeWith(machines: MachineState[]) {
  const store = new Store([]);
  store.state = { ...store.state, focus: "sidebar", machines: new Map(machines.map((m) => [m.key, m])), order: machines.map((m) => m.key), view: null } as unknown as Store["state"];
  return store;
}

/** What a client paints of a box, with the dot, the bar and the underline taken off: the rows a reader reads. */
const readable = (s: string) => s.replace(/^[ │]+/, "").replace(/^● /, "").replace(/[ ▰▱]+$/, "").trimEnd();

test("the three rows paint at the top of the sidebar, in the order the daemon printed them", async () => {
  const p = await paint(storeWith([machine(UP, "pi", [view()])]));
  try {
    const first = p.rowOf("Folder");
    const lines = [1, 2, 3].map((i) => readable(p.side(first + i)));
    const boxes = panelBoxes(machinePanels(new Map([[UP, machine(UP, "pi", [view()])]]), [UP]), "sidebar");
    assert.deepEqual(lines, boxes[0]!.lines.map(panelPlain), "the terminal reads the rows the page and the phone read");
    assert.ok(p.rowOf("covey") < first, "under the title row");
    assert.ok(first < p.rowOf("pi project"), "above the list");
    assert.match(p.side(first + 3), /●/, "the status row has its dot");
  } finally { p.unmount(); }
});

test("a failing panel shows its reason in the panel, and a click below the panel opens the row painted there", async () => {
  const store = storeWith([machine(UP, "pi", [view({ state: "failed", reason: "the folder is locked: /srv/in", rows: [] })])]);
  const opened: string[] = [];
  (store as unknown as { select: (s: { threadId: string }) => Promise<void> }).select = async (sel: { threadId: string }) => { opened.push(sel.threadId); };
  const p = await paint(store);
  try {
    const title = p.rowOf("Folder");
    assert.match(p.side(title), /Folder/);
    assert.match(p.side(p.rowOf("the folder is locked")), /the folder is locked: \/srv\/in/, "the reason is a row of the panel");
    await p.click(p.rowOf("pi thread"));
    assert.deepEqual(opened, ["t"], "the row under the panel is the row the click reaches");
  } finally { p.unmount(); }
});

test("a machine that is not the owner says where the panel runs, and an owner that is away says so", async () => {
  const away = view({ runsHere: false, state: "elsewhere", rows: [], reason: "runs on pi", owner: { id: "pi", name: "pi" } });
  const lone = await paint(storeWith([machine(OTHER, "laptop", [away])]));
  try { assert.match(lone.side(lone.rowOf("runs on pi")), /runs on pi, which is away/); } finally { lone.unmount(); }
  const both = await paint(storeWith([machine(OTHER, "laptop", [away]), machine(UP, "pi", [view()])]));
  try {
    assert.ok(both.rowOf("has files") > 0, "the owner's rows are shown when the owner is connected");
    assert.equal(both.frame.filter((l) => l.slice(0, 33).includes("Folder")).length, 1, "one box for one panel");
  } finally { both.unmount(); }
});

test("a panel is cut to its room: the rows that do not fit are counted, the notice is kept", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ kind: "text" as const, text: `row ${i}` }));
  const cells = panelCells(panelBoxes([{ machineId: "pi", name: "pi", fleet: null, away: false, panels: [view({ rows, state: "failed", reason: "late" })] }]), 8);
  assert.ok(cells.length <= 8, `${cells.length} rows in a room of 8`);
  assert.equal(cells.at(-1)!.kind, "rule");
  assert.ok(cells.some((c) => c.kind === "more"));
  assert.ok(cells.some((c) => c.kind === "notice" && c.text === "late"));
});

test("a panel that changes after the client mounted is repainted: the machine's panels move inside a map that keeps its identity", async () => {
  const m = machine(UP, "pi", [view({ state: "waiting", rows: [] })]);
  const store = storeWith([m]);
  const p = await paint(store);
  try {
    p.rowOf("waiting for its first run");
    m.panels = [view()];
    (store as unknown as { touch(): void }).touch();
    await new Promise((r) => setTimeout(r, 300));
    // `paint` read the frames once; read what has been written since.
    assert.ok(p.latest().some((l) => l.slice(0, 33).includes("files: 3")), `the new rows were never painted:\n${p.latest().join("\n")}`);
  } finally { p.unmount(); }
});
