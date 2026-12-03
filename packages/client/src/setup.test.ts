import { test } from "node:test";
import assert from "node:assert/strict";
import type { SetupRow } from "@covey/protocol";
import { claudeReady, setupAction, setupLine, setupNote, setupTodo } from "./setup.js";

const row = (o: Partial<SetupRow> & Pick<SetupRow, "id">): SetupRow => ({
  label: o.id, need: "recommended", ok: false, cause: "logged-out", detail: "not logged in", command: null, hint: null, ...o,
});

test("a row says its state, its need, and its one action", () => {
  assert.equal(setupLine(row({ id: "claude", label: "Claude Code", need: "required", ok: true, cause: null, detail: "2.1.3, logged in" })), "✓ Claude Code: 2.1.3, logged in");
  assert.equal(setupLine(row({ id: "gh", label: "GitHub CLI", command: "gh auth login" })), "✗ GitHub CLI (recommended): not logged in — !gh auth login");
  assert.equal(setupLine(row({ id: "glab", label: "GitLab CLI", need: "optional", cause: "not-installed", detail: "not installed", hint: "Install it from x" })), "· GitLab CLI (optional): not installed — Install it from x");
  assert.equal(setupAction(row({ id: "gh", ok: true, command: "gh auth login" })), "", "a row that is done has nothing to do");
});

test("the rows to do come required first", () => {
  const rows = [row({ id: "glab", need: "optional" }), row({ id: "gh" }), row({ id: "claude", need: "required" }), row({ id: "android", ok: true })];
  assert.deepEqual(setupTodo(rows).map((r) => r.id), ["claude", "gh", "glab"]);
});

test("the first-run note puts Claude Code's login first when the chat cannot answer yet", () => {
  const rows = [row({ id: "claude", label: "Claude Code", need: "required", command: "claude /login" }), row({ id: "gh", command: "gh auth login" })];
  assert.equal(claudeReady(rows), false);
  const note = setupNote(rows, "pi");
  assert.match(note, /^Setup checklist for pi:/);
  assert.match(note, /Type !claude \/login here/);
  const ready = setupNote([{ ...rows[0]!, ok: true, cause: null }, rows[1]!], "pi");
  assert.doesNotMatch(ready, /comes first/);
  assert.match(ready, /covey never sees it/);
});
