import { test } from "node:test";
import assert from "node:assert/strict";
import type { SetupRow } from "@covey/protocol";
import { noteFold } from "./timeline.js";
import { claudeReady, setupAction, setupLine, setupNote, setupPickLine, setupTodo } from "./setup.js";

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
  // The instruction is the first line, which a folded note still shows (#321).
  assert.equal(noteFold(note).lead, "To log in to Claude Code, type !claude /login here. The chat runs on it.");
  assert.match(note, /\nSetup checklist for pi:\n/);
  const ready = setupNote([{ ...rows[0]!, ok: true, cause: null }, rows[1]!], "pi");
  assert.doesNotMatch(ready, /comes first/);
  assert.match(ready, /covey never sees it/);
});

test("a ready Claude Code leads the note with what a ! command does", () => {
  const rows = [row({ id: "claude", label: "Claude Code", need: "required", ok: true, cause: null, detail: "2.1.3, logged in" }), row({ id: "gh", command: "gh auth login" })];
  assert.equal(noteFold(setupNote(rows, "pi")).lead, "To set up a row below, type its ! command here.");
  const done = setupNote([rows[0]!], "pi");
  assert.equal(done, "Setup checklist for pi:\n  ✓ Claude Code: 2.1.3, logged in");
});

test("a pick row keeps the ! command and drops the detail", () => {
  const claude = row({ id: "claude", label: "Claude Code", need: "required", detail: "2.1.337, not logged in", command: "claude /login" });
  assert.equal(setupPickLine(claude), "✗ Claude Code: not logged in — !claude /login");
  assert.equal(setupPickLine(row({ id: "gh", label: "GitHub CLI", command: "gh auth login" })), "✗ GitHub CLI (recommended): not logged in — !gh auth login");
  const ok = row({ id: "claude", label: "Claude Code", need: "required", ok: true, cause: null, detail: "2.1.3, logged in" });
  assert.equal(setupPickLine(ok), setupLine(ok));
});
