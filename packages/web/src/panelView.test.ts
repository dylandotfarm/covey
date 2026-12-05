/**
 * Panels on the page (#249). node has no DOM, so the painter runs against a
 * stub of the five calls `h()` makes. It is the real painter and the real
 * `panelBoxes`; what the stub cannot say is how it looks, which a browser has
 * to (see the PR for what was run in one).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { panelBoxes, panelPlain } from "@covey/client";
import type { PanelView } from "@covey/protocol";
import { addMachine, panelsOf, type State } from "./state.js";

class Node_ {
  attrs: Record<string, string> = {};
  kids: (Node_ | { text: string })[] = [];
  constructor(readonly tag: string) {}
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  addEventListener() {}
  append(...c: (Node_ | { text: string } | string)[]) { for (const x of c) this.kids.push(typeof x === "string" ? { text: x } : x); }
}
(globalThis as unknown as { document: unknown }).document = { createElement: (t: string) => new Node_(t), createTextNode: (text: string) => ({ text }) };
const { panelNode } = await import("./panelView.js");

const textOf = (n: Node_ | { text: string }): string => ("text" in n ? n.text : n.kids.map(textOf).join(""));
const find = (n: Node_ | { text: string }, pred: (x: Node_) => boolean, out: Node_[] = []): Node_[] => { if (!("text" in n)) { if (pred(n)) out.push(n); n.kids.forEach((k) => find(k, pred, out)); } return out; };

const view = (over: Partial<PanelView> = {}): PanelView => ({
  extension: "files", id: "files", place: "sidebar", title: "Folder", scope: { kind: "covey" }, fleet: null,
  owner: { id: "m1", name: "pi" }, runsHere: true, state: "ok", every: "1h",
  rows: [
    { kind: "text", label: "time", text: "10:00:00" },
    { kind: "text", label: "files", text: "3" },
    { kind: "status", label: "folder", text: "has files", tone: "ok" },
  ],
  ...over,
});

function stateWith(...panels: [string, string, PanelView[], boolean][]): State {
  const s = { machines: new Map() } as unknown as State;
  for (const [key, name, views, connected] of panels) {
    const slot = addMachine(s, key, name, key === panels[0]![0]);
    slot.conn = connected ? "connected" : "offline";
    slot.panels = views;
  }
  return s;
}

test("the three rows paint as the three lines every client reads", () => {
  const s = stateWith(["ws://pi:3790", "pi", [view()], true]);
  const [box] = panelBoxes(panelsOf(s));
  const node = panelNode(box!) as unknown as Node_;
  const rows = find(node, (x) => x.attrs.class?.startsWith("panel-row")).map(textOf);
  assert.deepEqual(rows, box!.lines.map(panelPlain));
  assert.deepEqual(rows, ["time: 10:00:00", "files: 3", "folder: has files"]);
  assert.equal(find(node, (x) => x.attrs.class === "dot ok").length, 1, "the status dot is green");
  assert.equal(find(node, (x) => x.attrs.class === "panel-notice").length, 0);
});

test("a failing panel puts its reason in the box; text and links never become markup", () => {
  const s = stateWith(["ws://pi:3790", "pi", [view({ state: "failed", reason: "exit 3: <b>locked</b>", rows: [{ kind: "text", text: "<img src=x onerror=alert(1)>", link: { kind: "pull", label: "#1", url: "https://x/1" } }] })], true]);
  const node = panelNode(panelBoxes(panelsOf(s))[0]!) as unknown as Node_;
  assert.equal(node.attrs.class, "panel error");
  assert.equal(textOf(find(node, (x) => x.attrs.class === "panel-notice")[0]!), "exit 3: <b>locked</b>");
  const a = find(node, (x) => x.tag === "a")[0]!;
  assert.equal(a.attrs.href, "https://x/1");
  assert.equal(textOf(a), "<img src=x onerror=alert(1)>", "a text node, so a browser shows the characters");
  assert.equal(find(node, (x) => x.tag === "img").length, 0);
});

test("a machine that is not the owner says where the panel runs, and the owner's rows win when it is there", () => {
  const away = view({ runsHere: false, state: "elsewhere", rows: [], reason: "runs on pi" });
  const alone = panelBoxes(panelsOf(stateWith(["ws://laptop:3790", "laptop", [away], true])));
  assert.equal(alone[0]!.notice, "runs on pi, which is away");
  const both = panelBoxes(panelsOf(stateWith(["ws://laptop:3790", "laptop", [away], true], ["ws://pi:3790", "pi", [view()], true])));
  assert.equal(both.length, 1);
  assert.equal(both[0]!.lines.length, 3);
});
