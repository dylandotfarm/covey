import { test } from "node:test";
import assert from "node:assert/strict";
import type { ApprovalItem } from "@covey/protocol";
import { approvalFold } from "./approval.js";

const at = "2026-12-06T00:00:00Z";
const item: ApprovalItem = {
  id: "req:r", threadId: "c", turnId: "t", seq: 1, createdAt: at, updatedAt: at, kind: "approval", requestId: "r", toolUseId: null,
  toolName: "covey admin", input: { type: "machine.rotateToken" }, summary: "Rotate the token of box", details: "A phone with the old token cannot connect.",
  suggestions: [], status: "pending", decidedAt: null,
};

test("a question covey asks is one line, with what it does and the raw command folded (#331)", () => {
  assert.deepEqual(approvalFold(item), { line: "Rotate the token of box?", details: 'A phone with the old token cannot connect.\n\n{\n "type": "machine.rotateToken"\n}' });
  // An item from before #331 has no details: the raw command is still there to open.
  assert.equal(approvalFold({ ...item, details: undefined, summary: "Delete x." })!.line, "Delete x?");
  // A session's own tool approval is painted as it always was.
  assert.equal(approvalFold({ ...item, toolName: "Bash" }), null);
});
