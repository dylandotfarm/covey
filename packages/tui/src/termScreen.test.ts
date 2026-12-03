import { test } from "node:test";
import assert from "node:assert/strict";
import { TermScreen, keyBytes } from "./termScreen.js";
import type { Line } from "./lines.js";

/**
 * The screen of a `!` command that took the panel. These hold the emulator to
 * what a program expects of a terminal: a cursor move lands where it says, a
 * colour is the reader's own terminal colour, and a key is the bytes an xterm
 * sends for it.
 */

const text = (l: Line) => l.map((s) => s.text).join("");
const written = (screen: TermScreen, data: string) => new Promise<void>((r) => screen.write(data, r));

test("a program that redraws is painted as it ends, not as a log of every frame", async () => {
  const screen = new TermScreen(20, 4);
  await written(screen, "first\r\nsecond\x1b[1A\rFIRST");
  const rows = screen.lines();
  assert.equal(rows.length, 4, "one row per row of the screen the program was told");
  // The cursor stands after the word it just wrote, as one inverted cell.
  assert.equal(text(rows[0]!), "FIRST ");
  assert.equal(text(rows[1]!), "second");
});

test("the cursor is one inverted cell, so a reader sees where typing goes", async () => {
  const screen = new TermScreen(20, 3);
  await written(screen, "name: ");
  const row = screen.lines()[0]!;
  const cursor = row.find((s) => s.inverse);
  assert.ok(cursor);
  assert.equal(text(row), "name:  ");
});

test("a colour is the reader's own terminal colour, by name", async () => {
  const screen = new TermScreen(20, 2);
  await written(screen, "\x1b[31mred\x1b[0m \x1b[38;2;1;2;3mrgb");
  const row = screen.lines()[0]!;
  assert.equal(row.find((s) => s.text === "red")?.color, "red");
  assert.equal(row.find((s) => s.text.startsWith("rgb"))?.color, "#010203");
});

test("a resize changes the screen the program draws on", () => {
  const screen = new TermScreen(20, 2);
  screen.resize(40, 6);
  assert.equal(screen.cols, 40);
  assert.equal(screen.lines().length, 6);
});

test("a key is the bytes an xterm sends for it", () => {
  assert.equal(keyBytes("", { upArrow: true }), "\x1b[A");
  assert.equal(keyBytes("", { return: true }), "\r");
  assert.equal(keyBytes("", { escape: true }), "\x1b");
  assert.equal(keyBytes("", { backspace: true }), "\x7f");
  assert.equal(keyBytes("", { tab: true, shift: true }), "\x1b[Z");
  // ctrl+c is the program's interrupt, through the pty's own line discipline.
  assert.equal(keyBytes("c", { ctrl: true }), "\x03");
  assert.equal(keyBytes("d", { ctrl: true }), "\x04");
  assert.equal(keyBytes("b", { meta: true }), "\x1bb");
  assert.equal(keyBytes("x", {}), "x");
});
