/**
 * A `handles` run (#313) through a whole engine: a rule's command may take its
 * event out of the batch, so covey sends no turn for it, and it always says so.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { projectPool } from "@covey/client";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";

const NOW = "2026-01-01T00:00:00Z";
const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};
const PROJECT = { id: "pa", title: "pa", workspaceRoot: "/tmp", repositoryIdentity: "org/a", defaultModel: null, createdAt: NOW, updatedAt: NOW } as Project;

function setup(t: { after(f: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "covey-handles-"));
  const db = new Db(dir);
  db.putProject(PROJECT);
  db.putThread({
    id: "ta", projectId: "pa", title: "ta", provider: "claude", sessionId: "sess-ta", model: null, permissionMode: "default", branch: null, worktreePath: null, status: "idle", lastError: null,
    pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null, pinnedAt: null, movedTo: null, createdAt: NOW, updatedAt: NOW,
  } as Thread);
  let clock = Date.parse("2026-11-14T10:00:00Z");
  const engine = new Engine(db, { ...MACHINE }, { now: () => clock, spawn: autoReply(fakeCli()), extensionsDir: join(dir, "extensions") });
  t.after(() => { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const install = (script: string, action: Record<string, unknown> = {}) => {
    const files: Record<string, string> = {
      "covey-extension.json": JSON.stringify({ name: "gate", rules: [{ id: "timer.gate", on: "timer.fired", do: [{ run: ["./gate.sh"], handles: true, ...action }] }] }),
      "gate.sh": script,
    };
    for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, "extensions", "gate"), { recursive: true }); writeFileSync(join(dir, "extensions", "gate", f), text); }
    const saved = engine.extensionSave({ name: "gate", scope: { kind: "project", pool: projectPool(PROJECT)! }, rev: null });
    return engine.extensionApprove({ name: "gate", hash: saved.hash!, rev: saved.rev }, "");
  };
  const fire = async () => {
    await engine.dispatch({ commandId: randomUUID(), type: "thread.timer", threadId: "ta", ms: 60_000, note: "wait" } as never);
    clock += 61_000;
    await engine.fireTimers();
    await settle();
    await engine.events.idle();
  };
  const items = () => engine.threadSnapshot("ta").items;
  const turns = () => items().filter((i) => i.kind === "user").length;
  const notes = () => items().filter((i) => i.kind === "note").map((i) => (i as unknown as { text: string; tone?: string }).text);
  const row = () => db.listEvents({ thread: "ta", kind: "timer.fired" })[0]!;
  return { engine, install, fire, turns, notes, row, dir };
}

const sh = (line: string) => `#!/bin/sh\ncat > /dev/null\necho '${line}'\n`;

test("a handled event takes no turn, writes the command's note, and the journal says who handled it", async (t) => {
  const s = setup(t);
  s.install(sh('{"handled": true, "note": "The gate handled this timer."}'));
  await s.fire();
  assert.equal(s.turns(), 0, "no turn went");
  assert.ok(s.notes().includes("The gate handled this timer."), s.notes().join("\n"));
  const acts = s.row().actions.map((a) => `${a.rule}:${a.state}:${a.detail ?? ""}`);
  assert.ok(acts.includes("timer.gate:done:handled"), acts.join("\n"));
  assert.ok(acts.includes("timer.turn:skipped:handled by timer.gate"), acts.join("\n"));
});

test("a handled event with no note of its own still writes one", async (t) => {
  const s = setup(t);
  s.install(sh('{"handled": true}'));
  await s.fire();
  assert.equal(s.turns(), 0);
  assert.ok(s.notes().some((n) => /The rule timer\.gate of the extension gate handled timer\.fired, so covey sends no turn for it/.test(n)), s.notes().join("\n"));
});

test("an event the command did not handle goes on as before", async (t) => {
  const s = setup(t);
  s.install(sh('{"handled": false}'));
  await s.fire();
  assert.equal(s.turns(), 1, "the turn went");
});

test("a command that fails or prints no verdict handles nothing, and the reader is told", async (t) => {
  const s = setup(t);
  s.install("#!/bin/sh\necho 'all good'\n");
  await s.fire();
  assert.equal(s.turns(), 1, "the turn went");
  assert.ok(s.notes().some((n) => /could not decide about timer\.fired .*: the last line of its output is not JSON\. Covey goes on as before/.test(n)), s.notes().join("\n"));
});

test("worktree needs handles, and a handles run has a shorter time limit", async (t) => {
  const s = setup(t);
  assert.throws(() => s.install(sh("{}"), { handles: false, worktree: true }), (e: EngineError) => /gives "worktree" without "handles"/.test(e.message));
  assert.throws(() => s.install(sh("{}"), { timeout: "6m" }), (e: EngineError) => /from 1s to 5m, because the batch waits for a handles run/.test(e.message));
  assert.deepEqual(s.engine.ruleTest("ta", { kind: "timer.fired", data: { round: 1 } }).plan.map((p) => p.rule), ["timer.turn"], "a refused set is not in force");
});

test("rule test shows a handles run first, before every other action", async (t) => {
  const s = setup(t);
  s.install(sh("{}"));
  const plan = s.engine.ruleTest("ta", { kind: "timer.fired", data: { round: 1 } }).plan;
  assert.equal(plan[0]!.rule, "timer.gate");
  assert.match(plan[0]!.action, /run .*gate\.sh \(handles\)/);
});

test("a push from a run with no worktree is not done, so the event is not handled", async (t) => {
  const s = setup(t);
  s.install(sh('{"handled": true, "push": true}'));
  await s.fire();
  assert.equal(s.turns(), 1, "the turn went");
  assert.ok(s.notes().some((n) => /Covey did not push: a push is only for a run with "worktree": true/.test(n)), s.notes().join("\n"));
});
