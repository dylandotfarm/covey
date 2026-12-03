import { test } from "node:test";
import assert from "node:assert/strict";
import type { ShellRunItem, TimelineItem } from "@covey/protocol";
import { MAX_RUN_LINKS, RunAttach, RunSizing, liveShellRun, pasteData, shellStatus, terminalLinks } from "./shellPanel.js";

const shell = (o: Partial<ShellRunItem> = {}): ShellRunItem => ({
  id: "sh:1", threadId: "t", turnId: null, seq: 1, createdAt: "", updatedAt: "",
  kind: "shell", command: "claude /login", cwd: "/w", status: "running", exitCode: null, signal: null,
  terminalId: "term-1", panel: true, drew: true, output: null, ...o,
});

test("the live run is a running command with a stream that needs the panel", () => {
  assert.equal(liveShellRun([shell({ panel: false })]), null, "a command that only prints shows in its item");
  assert.equal(liveShellRun([shell({ status: "done", terminalId: null })]), null);
  assert.equal(liveShellRun([shell({ terminalId: null })]), null);
  const old = shell({ id: "sh:0", seq: 1, terminalId: "a" });
  const now = shell({ id: "sh:2", seq: 9, terminalId: "b" });
  const msg = { kind: "agent_message", id: "m", seq: 20 } as unknown as TimelineItem;
  assert.equal(liveShellRun([now, msg, old])?.terminalId, "b", "the newest wins over an item the daemon never closed");
});

test("a running command says whether it waits on the reader", () => {
  assert.equal(shellStatus(shell()), "running · waiting for an answer");
  assert.equal(shellStatus(shell({ panel: false })), "running…");
  assert.equal(shellStatus(shell({ status: "done", exitCode: 0, drew: false })), "exit 0");
});

test("a paste goes inside the markers only when the program asked for them", () => {
  assert.equal(pasteData("abc", false), "abc");
  assert.equal(pasteData("abc", true), "\x1b[200~abc\x1b[201~");
  assert.equal(pasteData("", true), "", "nothing typed is nothing sent, so a bare enter stays a bare enter");
});

test("an address that Ink broke at the edge is joined again", () => {
  const cols = 20;
  const rows = [
    "Browser didn't open?",
    "https://claude.ai/oa",
    "uth/authorize?code=t",
    "rue&state=abc",
    "",
    "Paste code here >",
  ];
  assert.deepEqual(terminalLinks(rows, cols), ["https://claude.ai/oauth/authorize?code=true&state=abc"]);
});

test("an address that ends short of the edge stands alone", () => {
  const rows = ["see https://example.com/a.", "next line here"];
  assert.deepEqual(terminalLinks(rows, 80), ["https://example.com/a"], "the full stop is the sentence's");
});

test("a row after a short address is never read as its tail", () => {
  assert.deepEqual(terminalLinks(["https://example.com/x", "word"], 40), ["https://example.com/x"]);
});

test("a hyperlink the program named is offered, newest last and once", () => {
  const stream = "\x1b]8;id=a;https://code.claude.com/docs/en/security\x07Security guide\x1b]8;;\x07";
  assert.deepEqual(terminalLinks(["https://code.claude.com/docs/en/security"], 80, stream), ["https://code.claude.com/docs/en/security"]);
  assert.deepEqual(terminalLinks([], 80, "\x1b]8;;file:///etc/passwd\x1b\\x\x1b]8;;\x1b\\"), [], "only the web");
});

test("the bar holds the newest few links", () => {
  const rows = Array.from({ length: 9 }, (_, i) => `https://example.com/${i}`);
  const got = terminalLinks(rows, 80);
  assert.equal(got.length, MAX_RUN_LINKS);
  assert.equal(got.at(-1), "https://example.com/8");
});

test("the attach gate drops what the scrollback already holds", () => {
  const run = new RunAttach("term-1");
  assert.equal(run.output("term-1", { kind: "output", data: "early" }), null, "before the answer, the bytes are in the scrollback");
  run.attached("early");
  assert.equal(run.output("term-2", { kind: "output", data: "x" }), null, "another stream");
  assert.equal(run.output("term-1", { kind: "ran", exitCode: 0, cwd: "/" }), null);
  assert.equal(run.output("term-1", { kind: "output", data: "late" }), "late");
  assert.equal(run.stream, "earlylate");
});

test("a sentence after an address that ends at the edge joins nothing", () => {
  const cols = 20;
  const rows = ["https://claude.ai/ab", "Paste code here", ""];
  assert.deepEqual(terminalLinks(rows, cols), ["https://claude.ai/ab"]);
  // Ink's own break: the rest of the address alone on the next row.
  assert.deepEqual(terminalLinks(["https://claude.ai/ab", "cdef", ""], cols), ["https://claude.ai/abcdef"]);
});

test("the attach gate passes a resize only once attached", () => {
  const run = new RunAttach("t");
  assert.equal(run.size("t", { kind: "resize", cols: 40, rows: 20 }), null);
  run.attached("");
  assert.equal(run.size("u", { kind: "resize", cols: 40, rows: 20 }), null);
  assert.deepEqual(run.size("t", { kind: "resize", cols: 40, rows: 20 }), { cols: 40, rows: 20 });
  assert.equal(run.size("t", { kind: "output", data: "x" }), null);
});

test("the client that started a command holds its size, and an attach never sends one", () => {
  const phone = new RunSizing();
  const tui = new RunSizing();
  phone.started("t", { cols: 40, rows: 20 });
  assert.equal(tui.holds("t"), false);
  assert.equal(tui.layout("t", { cols: 120, rows: 40 }), null, "the TUI adopted the command, so its window decides nothing");
  assert.deepEqual(phone.layout("t", { cols: 40, rows: 16 }), { cols: 40, rows: 16 }, "the keyboard opened on the phone");
  assert.equal(phone.layout("t", { cols: 40, rows: 16 }), null, "the same size twice is sent once");
  phone.resized("t", { cols: 40, rows: 16 });
  assert.equal(phone.holds("t"), true, "the echo of its own resize keeps the hold");
});

test("a reader who types elsewhere takes the size there, and the first client lets go", () => {
  const phone = new RunSizing();
  const tui = new RunSizing();
  phone.started("t", { cols: 40, rows: 20 });
  assert.deepEqual(tui.typed("t", { cols: 120, rows: 40 }), { cols: 120, rows: 40 });
  assert.equal(tui.typed("t", { cols: 120, rows: 40 }), null, "the next key sends no size");
  phone.resized("t", { cols: 120, rows: 40 });
  assert.equal(phone.holds("t"), false);
  assert.equal(phone.layout("t", { cols: 40, rows: 16 }), null, "the phone's window no longer moves the pty");
  phone.forget("t");
});

test("a holder that sends two sizes before the first echo keeps its hold", () => {
  const tui = new RunSizing();
  tui.started("t", { cols: 80, rows: 24 });
  assert.deepEqual(tui.layout("t", { cols: 90, rows: 24 }), { cols: 90, rows: 24 }, "a drag, step one");
  assert.deepEqual(tui.layout("t", { cols: 100, rows: 24 }), { cols: 100, rows: 24 }, "step two, before any echo");
  tui.resized("t", { cols: 90, rows: 24 });
  assert.equal(tui.holds("t"), true, "the first echo is this client's own");
  tui.resized("t", { cols: 100, rows: 24 });
  assert.equal(tui.holds("t"), true);
  assert.deepEqual(tui.layout("t", { cols: 110, rows: 24 }), { cols: 110, rows: 24 }, "it still follows its window");
});

test("another client's size between two echoes takes the hold", () => {
  const phone = new RunSizing();
  phone.started("t", { cols: 40, rows: 20 });
  phone.layout("t", { cols: 40, rows: 16 });
  phone.layout("t", { cols: 40, rows: 12 });
  phone.resized("t", { cols: 40, rows: 16 });
  phone.resized("t", { cols: 120, rows: 40 });
  assert.equal(phone.holds("t"), false);
  phone.resized("t", { cols: 40, rows: 12 });
  assert.equal(phone.holds("t"), false, "a late echo of its own does not give the hold back");
  assert.equal(phone.layout("t", { cols: 40, rows: 10 }), null);
});

test("a size the pty will have is never sent, so nothing waits for an echo that cannot come", () => {
  const tui = new RunSizing();
  tui.started("t", { cols: 80, rows: 24 });
  assert.equal(tui.layout("t", { cols: 80, rows: 24 }), null);
  tui.layout("t", { cols: 90, rows: 24 });
  assert.deepEqual(tui.layout("t", { cols: 80, rows: 24 }), { cols: 80, rows: 24 }, "back to the start of a drag is a change from 90");
  tui.resized("t", { cols: 90, rows: 24 });
  tui.resized("t", { cols: 80, rows: 24 });
  assert.equal(tui.holds("t"), true);
  const page = new RunSizing();
  page.attached("t", { cols: 80, rows: 24 });
  assert.equal(page.typed("t", { cols: 80, rows: 24 }), null, "typing at the size the pty has sends nothing");
  assert.equal(page.holds("t"), true);
});
