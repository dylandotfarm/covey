import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionSummary } from "@covey/protocol";
import { extensionNotes } from "./extensionRevs.js";

const ext = (rev: number, state: ExtensionSummary["state"] = "approved", hash = "h"): ExtensionSummary => ({ name: "rules", scope: { kind: "covey" }, rev, hash, state });

test("a machine behind the fleet says so, in the words of the design", () => {
  const fleet = [{ machine: "a", extensions: [ext(5)] }, { machine: "b", extensions: [ext(3)] }];
  assert.deepEqual(extensionNotes("b", fleet), ["rules at rev 3, the fleet is at rev 5"]);
  assert.deepEqual(extensionNotes("a", fleet), []);
});

test("a machine at the newest rev that has not approved the files is waiting", () => {
  const fleet = [{ machine: "a", extensions: [ext(5)] }, { machine: "b", extensions: [ext(5, "unapproved")] }];
  assert.deepEqual(extensionNotes("b", fleet), ["rules is waiting for approval on b"]);
});

test("the same name at another scope is another extension", () => {
  const other: ExtensionSummary = { ...ext(9), scope: { kind: "fleet", fleet: "work" } };
  const fleet = [{ machine: "a", extensions: [other] }, { machine: "b", extensions: [ext(3)] }];
  assert.deepEqual(extensionNotes("b", fleet), []);
});

test("nobody is told about a machine nobody asked about", () => {
  assert.deepEqual(extensionNotes("zzz", [{ machine: "a", extensions: [ext(1)] }]), []);
});

test("a disabled extension is named as switched off, not as waiting for approval", () => {
  const fleet = [{ machine: "a", extensions: [ext(5)] }, { machine: "b", extensions: [ext(5, "disabled")] }];
  assert.deepEqual(extensionNotes("b", fleet), ["rules is switched off on b"]);
  assert.deepEqual(extensionNotes("a", fleet), []);
});
