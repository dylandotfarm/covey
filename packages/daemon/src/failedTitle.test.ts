/**
 * A turn that failed never names a thread (#318).
 *
 * With Claude Code logged out, the first message of a thread came back as
 * "Not logged in · Please run /login", twice, and that sentence became the
 * thread's title. It stayed after the reader logged in and the next turn
 * worked. These tests drive whole turns through the engine with a fake CLI,
 * and the title model is off, so a title here is always the derived one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";
import { LOGIN_HINT, withLoginHint } from "./auth.js";

process.env.COVEY_ACTIVITY_MODEL = "off";
process.env.COVEY_TITLE_MODEL = "off";

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

const LOGGED_OUT = "Not logged in · Please run /login";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-failed-title-"));
  const db = new Db(dir);
  db.putProject({
    id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: null,
    defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Project);
  db.putThread({
    id: "t1", projectId: "p1", title: "New thread", titleAuto: true, provider: "claude", sessionId: "sess-t1", model: null,
    permissionMode: "default", branch: null, worktreePath: null, status: "idle", lastError: null,
    pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
    pinnedAt: null, movedTo: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Thread);
  const cli = fakeCli();
  const engine = new Engine(db, { ...MACHINE }, { spawn: autoReply(cli) });
  return {
    db, cli, engine,
    async send(text: string) {
      await engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: "t1", turnId: randomUUID(), text } as never);
      await settle();
    },
    cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("a first turn that fails leaves the thread unnamed", async () => {
  const h = setup();
  try {
    h.cli.refusal = LOGGED_OUT;
    await h.send("Say hello in five words.");
    assert.equal(h.db.getThread("t1")!.latestTurn?.state, "error");
    assert.equal(h.db.getThread("t1")!.title, "New thread");
    assert.equal(h.db.getThread("t1")!.titleAuto, true);
  } finally { h.cleanup(); }
});

test("the next turn that works names the thread from the first message", async () => {
  const h = setup();
  try {
    h.cli.refusal = LOGGED_OUT;
    await h.send("Say hello in five words.");
    h.cli.refusal = null;
    await h.send("try again");
    assert.equal(h.db.getThread("t1")!.latestTurn?.state, "completed");
    assert.equal(h.db.getThread("t1")!.title, "Say hello in five words.");
    // And a later turn does not rename it.
    await h.send("and once more");
    assert.equal(h.db.getThread("t1")!.title, "Say hello in five words.");
  } finally { h.cleanup(); }
});

test("a turn that works keeps the name it gave", async () => {
  const h = setup();
  try {
    await h.send("fix the reconnect loop");
    assert.equal(h.db.getThread("t1")!.title, "fix the reconnect loop");
    h.cli.refusal = LOGGED_OUT;
    await h.send("go on");
    assert.equal(h.db.getThread("t1")!.title, "fix the reconnect loop", "a later failure takes no name away");
  } finally { h.cleanup(); }
});

test("the refusal shows once, with the command that works in covey", async () => {
  const h = setup();
  try {
    h.cli.refusal = LOGGED_OUT;
    await h.send("Say hello in five words.");
    const items = h.db.listItems("t1", 500).items;
    const said = items.filter((i) => (i.kind === "assistant" || i.kind === "error") && "text" in i && i.text.includes("Not logged in"));
    assert.equal(said.length, 1, JSON.stringify(said));
    assert.equal(said[0]!.kind, "error");
    assert.equal((said[0] as { text: string }).text, `${LOGGED_OUT}\n${LOGIN_HINT}`);
  } finally { h.cleanup(); }
});

test("the login hint goes under a /login only", () => {
  assert.equal(withLoginHint(LOGGED_OUT), `${LOGGED_OUT}\n${LOGIN_HINT}`);
  assert.equal(withLoginHint("API Error: 500"), "API Error: 500");
  assert.equal(withLoginHint("see /loginfo"), "see /loginfo");
  assert.equal(withLoginHint(withLoginHint(LOGGED_OUT)), `${LOGGED_OUT}\n${LOGIN_HINT}`, "never twice");
});

test("a turn the usage limit holds keeps its name", async () => {
  const h = setup();
  try {
    h.cli.refusal = `You've hit your session limit · resets 12:10am (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
    await h.send("write the tests");
    assert.ok(h.db.getThread("t1")!.usageLimit, "covey holds the turn");
    assert.equal(h.db.getThread("t1")!.title, "write the tests");
  } finally { h.cleanup(); }
});
