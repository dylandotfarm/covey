import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionSummary } from "@covey/protocol";
import { actionPrompt, actionTarget, liveActions } from "./actions.js";

test("a target names an action by its id and nothing else", () => {
  assert.equal(actionTarget("covey:run/open-workspace"), "open-workspace");
  assert.equal(actionTarget("covey:run/a.b_c-1"), "a.b_c-1");
  for (const bad of ["covey:run/", "covey:run/-x", "covey:run/A", "covey:run/a b", "covey:run/a/b", "covey:run/a?x=1", "covey:run/a#x", "covey:open/a", "https://x/covey:run/a", "COVEY:RUN/a", `covey:run/${"a".repeat(65)}`, "covey:run/a\u001b"]) {
    assert.equal(actionTarget(bad), null, bad);
  }
});

const ext = (name: string, state: ExtensionSummary["state"], scope: ExtensionSummary["scope"], ids: string[]): ExtensionSummary =>
  ({ name, scope, rev: 1, hash: "h", state, actions: ids.map((id) => ({ id, label: id })) });
const ctx = { fleet: "covey", pool: "github.com/a/b" };

test("only approved extensions that reach the project give live actions", () => {
  const live = liveActions([
    ext("a", "approved", { kind: "covey" }, ["one"]),
    ext("b", "suspended", { kind: "covey" }, ["two"]),
    ext("c", "approved", { kind: "project", pool: "github.com/x/y" }, ["three"]),
    ext("d", "approved", { kind: "project", pool: "github.com/a/b" }, ["four"]),
  ], ctx);
  assert.deepEqual([...live.keys()].sort(), ["four", "one"]);
  assert.equal(live.get("one")!.extension, "a");
});

test("an id two extensions define is live in neither", () => {
  const live = liveActions([ext("a", "approved", { kind: "covey" }, ["x", "y"]), ext("b", "approved", { kind: "covey" }, ["x"])], ctx);
  assert.deepEqual([...live.keys()], ["y"]);
});

test("the question names the manifest's label and the machine, never the reply's words", () => {
  const p = actionPrompt({ id: "x", label: "Open the workspace", extension: "acme" }, "box");
  assert.match(p.title, /Open the workspace/);
  assert.match(p.title, /box/);
  assert.match(p.detail, /acme/);
});
