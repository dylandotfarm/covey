import { test } from "node:test";
import assert from "node:assert/strict";
import { readActions } from "./actionConfig.js";

const files = new Map([["go.sh", Buffer.from("#!/bin/sh\n")]]);
const ok = { id: "open-workspace", label: "Open the workspace", run: ["./go.sh"] };

test("a good action is read, and none is an empty list", () => {
  assert.deepEqual(readActions(undefined, files), []);
  const r = readActions([ok], files);
  assert.ok(Array.isArray(r));
  assert.equal(r[0]!.id, "open-workspace");
  assert.equal(r[0]!.timeoutMs, 30_000);
});

test("a wrong field is refused by name, and arguments are refused until a later version", () => {
  const bad = (a: unknown, text: RegExp) => { const r = readActions([a], files); assert.ok("error" in r && text.test(r.error), JSON.stringify(r)); };
  bad({ ...ok, id: "Open" }, /"id"/);
  bad({ ...ok, label: "" }, /"label"/);
  bad({ ...ok, run: [] }, /"run"/);
  bad({ ...ok, run: ["./missing.sh"] }, /no such file/);
  bad({ ...ok, args: [{ name: "x", type: "string" }] }, /no arguments/);
  bad({ ...ok, extra: 1 }, /not a field/);
  bad({ ...ok, timeout: "forever" }, /"timeout"/);
  const twice = readActions([ok, ok], files);
  assert.ok("error" in twice && /twice/.test(twice.error));
});
