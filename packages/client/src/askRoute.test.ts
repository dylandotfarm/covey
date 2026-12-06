import { test } from "node:test";
import assert from "node:assert/strict";
import { askRouteLabel } from "./askRoute.js";

test("a route on this machine reads as before", () => {
  assert.equal(askRouteLabel({ to: "s", state: "supervisor", at: "x" }), "sent to the thread that spawned this one; you can still answer it here");
  assert.equal(askRouteLabel(undefined), null);
  assert.match(askRouteLabel({ to: "s", state: "escalated", at: "x", reason: "its supervisor is archived" })!, /^escalated to you: its supervisor is archived/);
});

test("a supervisor on another machine is named, and one that does not answer says so (#306)", () => {
  const route = { to: "s", state: "supervisor" as const, at: "x", machineId: "m2", machineName: "dylan" };
  assert.equal(askRouteLabel({ ...route, away: "no answer in 10s" }), "waits for the thread that spawned this one on dylan, which does not answer (no answer in 10s); you can answer it here");
  assert.equal(askRouteLabel({ ...route, deliveredAt: "y" }), "sent to the thread that spawned this one on dylan; you can still answer it here");
});
