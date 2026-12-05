import { test } from "node:test";
import assert from "node:assert/strict";
import type { PanelView } from "@covey/protocol";
import { panelBoxes, panelPlain, type MachinePanels } from "./panels.js";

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
const machine = (over: Partial<MachinePanels> = {}): MachinePanels => ({ machineId: "m1", name: "dylan", fleet: null, away: false, panels: [view()], ...over });

test("three rows come to three lines of plain text", () => {
  const [box] = panelBoxes([machine()]);
  assert.deepEqual(box!.lines.map(panelPlain), ["time: 10:00:00", "files: 3", "folder: has files"]);
  assert.equal(box!.notice, undefined);
  assert.equal(box!.tone, "ok");
});

test("a meter reads as a fraction and as text; a link as its label", () => {
  const [box] = panelBoxes([machine({ panels: [view({ rows: [
    { kind: "meter", label: "usage", value: 45, max: 100 },
    { kind: "meter", label: "quota", value: 3, max: 4, text: "3 of 4" },
    { kind: "link", link: { kind: "pull", label: "#12", url: "https://x/y/pull/12" } },
  ] })] })]);
  assert.deepEqual(box!.lines.map(panelPlain), ["usage: 45%", "quota: 3 of 4", "#12"]);
  assert.equal(box!.lines[0]!.fraction, 0.45);
  assert.equal(box!.lines[2]!.link!.url, "https://x/y/pull/12");
});

test("a failure is the reason inside the panel, with the last rows under it", () => {
  const [box] = panelBoxes([machine({ panels: [view({ state: "failed", reason: "files/files: row 1: wrong" })] })]);
  assert.equal(box!.notice, "files/files: row 1: wrong");
  assert.equal(box!.tone, "error");
  assert.equal(box!.lines.length, 3);
  const [none] = panelBoxes([machine({ panels: [view({ state: "failed", reason: "exit 3", rows: [] })] })]);
  assert.equal(none!.notice, "exit 3");
  assert.deepEqual(none!.lines, []);
});

test("a machine that is not the owner says where the panel runs; the owner's answer wins when both are connected", () => {
  const here = machine({ machineId: "m2", name: "laptop", panels: [view({ runsHere: false, state: "elsewhere", rows: [], reason: "runs on dylan" })] });
  const [alone] = panelBoxes([here]);
  assert.equal(alone!.notice, "runs on dylan, which is away", "the owner is not connected, so the box says so and is not empty");
  assert.deepEqual(alone!.lines, []);
  const both = panelBoxes([here, machine()]);
  assert.equal(both.length, 1, "one box for one panel");
  assert.deepEqual(both[0]!.lines.map(panelPlain), ["time: 10:00:00", "files: 3", "folder: has files"]);
  const gone = panelBoxes([here, machine({ away: true })]);
  assert.equal(gone[0]!.notice, "runs on dylan, which is away");
});

test("two fleets keep their own boxes, and a place filters", () => {
  const work = machine({ machineId: "w", fleet: "work", panels: [view({ owner: { id: "w", name: "w" }, fleet: "work" })] });
  assert.equal(panelBoxes([machine(), work]).length, 2);
  assert.equal(panelBoxes([machine(), work], "summary").length, 0);
});
