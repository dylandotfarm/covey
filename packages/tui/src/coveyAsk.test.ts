/**
 * What the reader sees of a question covey asks itself, and of a `covey ask:`
 * turn (#331). The reader heard why in the conversation before the prompt, so
 * the prompt is one line and y or n, and the details fold. A `covey ask:` turn
 * is the supervisor's input, so it folds to one line with no list of choices.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ApprovalItem, UserMessageItem } from "@covey/protocol";
import { renderItem, lineText } from "./lines.js";

const base = { threadId: "c1", turnId: "t1", seq: 1, createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z" };
const ask: ApprovalItem = {
  ...base, id: "req:r1", kind: "approval", requestId: "r1", toolUseId: null, toolName: "covey admin",
  input: { type: "extension.approve", name: "merge-base", hash: "97db2be58a49ffff", rev: 1 },
  summary: "Approve the extension merge-base for the project github.com/dylandotfarm/covey",
  details: "it holds 1 rule that acts on pr.checks, and runs node ./merge-base.mjs on this machine",
  suggestions: [], status: "pending", decidedAt: null,
};
const paint = (item: ApprovalItem | UserMessageItem, open = false) =>
  renderItem(item, { width: 100, expanded: open ? new Set([item.id]) : new Set() }).map(lineText).filter((l) => l.trim());

test("a question covey asks is one plain line and y or n, with the details folded", () => {
  const shut = paint(ask);
  assert.equal(shut.length, 2, shut.join("\n"));
  assert.match(shut[0]!, /⚠ Approve the extension merge-base for the project github\.com\/dylandotfarm\/covey\?$/);
  assert.match(shut[1]!, /y yes {2}n no {2}▸ details/);
  assert.doesNotMatch(shut.join("\n"), /97db|merge-base\.mjs|always/, "the hash, the command and the rule stay folded");
  const open = paint(ask, true).join("\n");
  assert.match(open, /▾ details/);
  assert.match(open, /merge-base\.mjs/);
  assert.match(open, /97db2be58a49ffff/, "the raw command, hash and all, is one click away");
});

test("an answered question keeps its line and says the answer", () => {
  const done = paint({ ...ask, status: "denied", decidedAt: base.updatedAt });
  assert.equal(done.length, 1);
  assert.match(done[0]!, /covey\?  denied$/);
});

test("a tool approval offers always allow only when the session gave a rule to keep", () => {
  const bash: ApprovalItem = { ...ask, toolName: "Bash", input: { command: "ls" }, summary: "List files", details: undefined };
  assert.doesNotMatch(paint(bash).join("\n"), /always allow/);
  assert.match(paint({ ...bash, suggestions: [{ type: "addRules" }] }).join("\n"), /a always allow/);
});

test("a covey ask: turn folds to who asks and what, with no list of choices", () => {
  const turn: UserMessageItem = {
    ...base, id: "u:1", kind: "user", system: true, attachments: [],
    text: [
      'covey ask: thread a5ac2538 "redesign", which you spawned, asks a question and waits for the answer.', "",
      "1. May I approve the merge-base extension?", "   - yes: approve it", "   - no: leave it", "",
      "Answer it with one --choice or --text for each question, in order:",
    ].join("\n"),
  };
  const shut = paint(turn);
  assert.equal(shut.length, 1, shut.join("\n"));
  assert.match(shut[0]!, /▸ covey ask · thread a5ac2538 "redesign" asks a question: May I approve the merge-base extension\?/);
  assert.doesNotMatch(shut[0]!, /- yes/);
  assert.match(paint(turn, true).join("\n"), /yes: approve it/, "opened, the supervisor's whole turn is there to read");
  // A reader's message that happens to start the same way is the reader's own.
  assert.match(paint({ ...turn, system: undefined }).join("\n"), /yes: approve it/);
});
