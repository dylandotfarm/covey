/**
 * Panels on the phone (#249): the state, the lazy load and the failure box,
 * in node. Nothing here is Hermes or a device; `react-native` does not load in
 * node, so the painter is tested through its loader and the sandbox below.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { panelPlain } from "@covey/client";
import type { PanelView } from "@covey/protocol";
import { applyPanels, boxesFor, machinePanels, type PanelMachine, type PanelMap } from "./panels";
import { loadPanels, unpaintable } from "./panelLoader";

// The same fixture as packages/client/src/panels.test.ts: the three rows of the issue.
const view = (over: Partial<PanelView> = {}): PanelView => ({
  extension: "files", id: "files", place: "sidebar", title: "Folder", scope: { kind: "covey" }, fleet: null,
  owner: { id: "m1", name: "dylan" }, runsHere: true, state: "ok", every: "1h",
  rows: [
    { kind: "text", label: "time", text: "10:00:00" },
    { kind: "text", label: "files", text: "3" },
    { kind: "status", label: "folder", text: "has files", tone: "ok" },
  ],
  ...over,
});
const owner: PanelMachine = { key: "ws://a", name: "dylan", machineId: "m1", fleet: null, connected: true };
const other: PanelMachine = { key: "ws://b", name: "laptop", machineId: "m2", fleet: null, connected: true };

test("a machine's list replaces its last list; a list that did not change changes nothing", () => {
  const map: PanelMap = new Map();
  assert.equal(applyPanels(map, "ws://a", [view()]), true);
  assert.equal(applyPanels(map, "ws://a", [view()]), false);
  assert.equal(applyPanels(map, "ws://a", [view({ state: "failed", reason: "x" })]), true);
  assert.equal(map.get("ws://a")![0]!.state, "failed");
  assert.equal(applyPanels(map, "ws://a", []), true, "a panel that went away is a list without it");
  assert.equal(map.has("ws://a"), false);
});

test("a machine with no connection is away", () => {
  const map: PanelMap = new Map([["ws://a", [view()]]]);
  assert.equal(machinePanels([{ ...owner, connected: false }], map)[0]!.away, true);
  assert.equal(machinePanels([owner], map)[0]!.machineId, "m1");
});

test("the phone paints the three rows the way the other clients do", () => {
  const map: PanelMap = new Map([["ws://a", [view()]]]);
  const { boxes, error } = boxesFor([owner], map, "sidebar");
  assert.equal(error, undefined);
  assert.deepEqual(boxes[0]!.lines.map(panelPlain), ["time: 10:00:00", "files: 3", "folder: has files"]);
  assert.equal(boxes[0]!.lines[2]!.tone, "ok");
});

test("a failing panel shows its reason in the box", () => {
  const map: PanelMap = new Map([["ws://a", [view({ state: "failed", reason: "the folder is locked", rows: [] })]]]);
  const [box] = boxesFor([owner], map, "sidebar").boxes;
  assert.equal(box!.notice, "the folder is locked");
  assert.equal(box!.tone, "error");
});

test("a machine that is not the owner says where the panel runs, also when the owner is away", () => {
  const map: PanelMap = new Map([["ws://b", [view({ runsHere: false, state: "elsewhere", rows: [], reason: "runs on dylan" })]]]);
  assert.equal(boxesFor([owner, other], map, "sidebar").boxes[0]!.notice, "runs on dylan");
  assert.equal(boxesFor([{ ...owner, connected: false }, other], map, "sidebar").boxes[0]!.notice, "runs on dylan, which is away");
  assert.equal(boxesFor([other], map, "sidebar").boxes[0]!.notice, "runs on dylan, which is away");
});

test("the phone has no summary pane, so the list paints those panels and a summary slot only its own", () => {
  const map: PanelMap = new Map([["ws://a", [view({ place: "summary" })]]]);
  assert.equal(boxesFor([owner], map, "sidebar").boxes.length, 1);
  assert.equal(boxesFor([owner], map, "summary").boxes.length, 1);
  assert.equal(boxesFor([owner], new Map([["ws://a", [view()]]]), "summary").boxes.length, 0);
});

test("a throwing load comes back as a value, and the box says which panel and why", () => {
  const r = loadPanels(() => { throw new TypeError("Cannot read properties of undefined (reading 'userAgent')"); });
  assert.equal(r.ok, false);
  assert.equal(unpaintable("Folder", !r.ok ? r.error : ""), "the panel Folder could not be painted: Cannot read properties of undefined (reading 'userAgent')");
  assert.equal(loadPanels(() => ({}) as never).ok, false, "a module with no painter is a failure, not a crash later");
});

test("nothing the app imports at start imports the panel painter", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const files = [...readdirSync(dir), ...readdirSync(join(dir, "components")).map((f) => `components/${f}`), ...readdirSync(join(dir, "screens")).map((f) => `screens/${f}`)];
  for (const f of files.filter((x) => /\.tsx?$/.test(x) && !/test/.test(x))) {
    const src = readFileSync(join(dir, f), "utf8");
    assert.equal(/^import .*["']\.{1,2}\/(\.\/)?PanelCard["']/m.test(src), false, `${f} imports PanelCard statically`);
  }
  assert.match(readFileSync(join(dir, "panelLoader.ts"), "utf8"), /=> require\("\.\/PanelCard"\)/, "it is loaded by a require inside a function");
});

test("the panel modules read no global at load", () => {
  // Not a run in React Native's globals: `react-native` and `@covey/client` do not load in a bare node context,
  // so this reads the source. A `navigator` or `process` named in these files is what the gray screen of #253 was.
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const f of ["panels.ts", "panelLoader.ts", "PanelCard.tsx", "PanelBoxView.tsx", "PanelSlot.tsx"]) {
    const src = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.equal(/\b(navigator|process)\b/.test(src), false, `${f} names navigator or process`);
  }
});
