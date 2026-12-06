import { test } from "node:test";
import assert from "node:assert/strict";
import { readPanelOutput, readPanels } from "./panelConfig.js";

const files = new Map([["panel.sh", Buffer.from("#!/bin/sh")]]);
const ok = { id: "files", place: "sidebar", run: ["./panel.sh"], every: "5m" };

test("a manifest panel is checked by name, never defaulted", () => {
  assert.deepEqual((readPanels([ok], files) as { id: string }[])[0]!.id, "files");
  assert.match((readPanels([{ ...ok, place: "footer" }], files) as { error: string }).error, /"place" of the panel files is one of sidebar, summary/);
  assert.match((readPanels([{ ...ok, run: ["./nope.sh"] }], files) as { error: string }).error, /holds no such file/);
  assert.match((readPanels([{ ...ok, every: "5s" }], files) as { error: string }).error, /from 1m to 24h/);
  assert.match((readPanels([{ ...ok, color: "red" }], files) as { error: string }).error, /"color" of the panel files is not a field/);
  assert.match((readPanels([ok, ok], files) as { error: string }).error, /written twice/);
  assert.match((readPanels([{ ...ok, events: { kinds: [] } }], files) as { error: string }).error, /events.kinds/);
});

test("rows of every kind are read; one wrong row refuses the whole answer", () => {
  const good = readPanelOutput(JSON.stringify({ title: "T", rows: [
    { kind: "text", label: "a", text: "b", link: { kind: "pull", label: "#1", url: "https://x/1" } },
    { kind: "meter", label: "m", value: 150, max: 100 },
    { kind: "status", text: "up", tone: "ok" },
    { kind: "link", link: { kind: "other", label: "docs", url: "https://x" } },
  ] }));
  assert.ok(!("error" in good));
  assert.equal((good as { rows: { value?: number }[] }).rows[1]!.value, 100, "a meter is held to its max");
  for (const [bad, why] of [
    [{ rows: [{ kind: "chart" }] }, /row 0: "kind" is one of text, meter, status, link/],
    [{ rows: [{ kind: "status", text: "x", tone: "blue" }] }, /"tone" of a status row/],
    [{ rows: [{ kind: "text", text: "x", extra: 1 }] }, /"extra" is not a field of a text row/],
    [{ rows: [{ kind: "text", text: "x", link: { kind: "pull", label: "a", url: "javascript:alert(1)" } }] }, /http or https/],
    [{ rows: "no" }, /"rows" of the output/],
    [{ rows: [], color: 1 }, /"color" is not a field of the output/],
  ] as [unknown, RegExp][]) assert.match((readPanelOutput(JSON.stringify(bad)) as { error: string }).error, why);
  assert.match((readPanelOutput("not json") as { error: string }).error, /not JSON/);
  assert.match((readPanelOutput(JSON.stringify({ rows: Array.from({ length: 51 }, () => ({ kind: "text", text: "x" })) })) as { error: string }).error, /51 rows/);
});

test("a row is one line of plain text: a control character refuses the answer by name", () => {
  // The TUI writes a row to the terminal as it is. A newline painted over the next
  // row, and an escape reached the terminal as a command.
  for (const [bad, why] of [
    [{ rows: [{ kind: "text", label: "files", text: "a.txt\nb.txt" }] }, /row 0: "text" holds the control character U\+000A/],
    [{ rows: [{ kind: "status", text: "up\u001b]52;c;aGk=\u0007", tone: "ok" }] }, /row 0: "text" holds the control character U\+001B/],
    [{ rows: [{ kind: "meter", label: "disk\t", value: 1 }] }, /row 0: "label" holds the control character U\+0009/],
    [{ rows: [{ kind: "link", link: { kind: "other", label: "docs\u009b2J", url: "https://x" } }] }, /row 0: "label" holds the control character U\+009B/],
    [{ title: "Box\r", rows: [] }, /the output: "title" holds the control character U\+000D/],
    [{ rows: [{ kind: "link", link: { kind: "other", label: "docs", url: "https://x/\u009b2J" } }] }, /row 0: "url" of a link is an http or https address/],
  ] as [unknown, RegExp][]) assert.match((readPanelOutput(JSON.stringify(bad)) as { error: string }).error, why);
  assert.match((readPanels([{ ...ok, title: "Fold\u001ber" }], files) as { error: string }).error, /"title" of the panel files is a short string of plain text/);
  assert.ok(!("error" in readPanelOutput(JSON.stringify({ rows: [{ kind: "text", text: "naïve — 日本 ✓" }] }))), "text that is not ASCII is still text");
});
