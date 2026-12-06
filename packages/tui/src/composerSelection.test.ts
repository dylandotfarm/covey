import { test } from "node:test";
import assert from "node:assert/strict";
import { wrapEditorLines } from "./editor.js";
import { composerLines, composerSelectedText, editorWindow } from "./composerSelection.js";
import { selectedText, wrappedRun } from "./lines.js";

test("a soft break carries the wrap marker and a newline does not", () => {
  const draft = "one two three\nfour";
  const rows = wrapEditorLines(draft, 8);
  const lines = composerLines(rows);
  assert.deepEqual(rows.map((r) => r.text), ["one two", "three", "four"]);
  assert.equal(lines[0]!.wrap, "space", "the wrapper broke at a space");
  assert.equal(lines[1]!.wrap, undefined, "the reader typed a newline");
  // A triple click takes the line the reader typed, not the row.
  assert.deepEqual(wrappedRun(lines, 1), { from: 0, to: 1 });
});

test("a token longer than the row breaks on a character", () => {
  const rows = wrapEditorLines("abcdefghij", 4);
  assert.equal(composerLines(rows)[0]!.wrap, "char");
});

test("the copy is a slice of the draft, with the newline and the spaces kept", () => {
  const draft = "first  line\n  indented";
  const rows = wrapEditorLines(draft, 40);
  const text = composerSelectedText(draft, rows, { line: 0, col: 6 }, { line: 1, col: 10 });
  assert.equal(text, " line\n  indented");
});

test("a copy across a soft break gives the draft back, as the transcript copy would", () => {
  const draft = "alpha beta gamma delta";
  const rows = wrapEditorLines(draft, 11);
  const lines = composerLines(rows);
  const last = rows.length - 1;
  const to = { line: last, col: rows[last]!.text.length };
  assert.equal(composerSelectedText(draft, rows, { line: 0, col: 0 }, to), draft);
  assert.equal(selectedText(lines, { line: 0, col: 0 }, to), draft);
});

test("a wide character is one cluster at two columns", () => {
  const draft = "日本 text";
  const rows = wrapEditorLines(draft, 40);
  // Columns 0..4 are the two wide characters.
  assert.equal(composerSelectedText(draft, rows, { line: 0, col: 0 }, { line: 0, col: 4 }), "日本");
});

test("the window keeps the caret's row on the screen", () => {
  const draft = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
  const rows = wrapEditorLines(draft, 40);
  assert.equal(editorWindow(rows, draft.length, 10), 10, "the caret at the end shows the last ten rows");
  assert.equal(editorWindow(rows, 0, 10), 0, "the caret at the start shows the first ten");
  assert.equal(editorWindow(rows, rows[3]!.start, 10), 3);
});
