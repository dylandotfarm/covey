import { test } from "node:test";
import assert from "node:assert/strict";
import { adminCommandError } from "./chat.js";

test("the chat may change the decision model and no other machine setting", () => {
  assert.equal(adminCommandError("machine.settings", { type: "machine.settings", decisions: null }), null);
  assert.match(adminCommandError("machine.settings", { type: "machine.settings", bind: "all" }) ?? "", /decision model/);
  assert.match(adminCommandError("machine.settings", { type: "machine.settings", decisions: null, webEnabled: true }) ?? "", /webEnabled/);
});
