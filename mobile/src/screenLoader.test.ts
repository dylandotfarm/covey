/**
 * A failure while the terminal screen loads must not take the app down (#253).
 * `run.ts` is the module the run view reads; it must load with the screen
 * module untouched, and a screen that throws must come back as a message.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadScreen } from "./screenLoader";
import { RunHolder } from "./run";

test("run.ts loads without loading the terminal screen", () => {
  // Importing RunHolder above loaded run.ts; none of it asked for the screen.
  assert.equal(typeof RunHolder, "function");
  assert.equal(Object.keys(require.cache ?? {}).some((k) => /termScreen/.test(k)), false);
});

test("a throwing load comes back as a message that names the error", () => {
  const r = loadScreen(() => { throw new TypeError("Cannot read properties of undefined (reading 'includes')"); });
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.error : "", /terminal screen could not load.*includes/);
});

test("a holder whose screen cannot load keeps the run and says why", async () => {
  const client = { rpc: async () => ({ scrollback: "", cols: 40, rows: 10 }) };
  let frames = 0;
  const holder = new RunHolder(
    () => client as never,
    () => { frames++; },
    (e) => { throw e; },
    () => loadScreen(() => { throw new Error("boom"); }),
  );
  const item = { id: "i", kind: "shell", command: "claude /login", terminalId: "t1", status: "running", panel: true, seq: 1 };
  const view = { machine: "m", threadId: "th", items: new Map([["i", item]]) };
  assert.doesNotThrow(() => holder.sync(view as never));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(holder.live?.screen, null);
  assert.match(holder.live?.error ?? "", /boom/);
  assert.ok(frames > 0);
});
