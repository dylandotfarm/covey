/**
 * Action links (#277), through a whole engine: a reader's click runs the
 * command of an approved extension and nothing the reply says.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { projectPool } from "@covey/client";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";

const NOW = "2026-01-01T00:00:00Z";
const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};
const project = (id: string, identity: string): Project => ({ id, title: id, workspaceRoot: "/tmp", repositoryIdentity: identity, defaultModel: null, createdAt: NOW, updatedAt: NOW } as Project);
const thread = (id: string, projectId: string): Thread => ({
  id, projectId, title: id, provider: "claude", sessionId: `sess-${id}`, model: null,
  permissionMode: "default", branch: null, worktreePath: null, status: "idle", lastError: null,
  pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
  pinnedAt: null, movedTo: null, createdAt: NOW, updatedAt: NOW,
} as Thread);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-action-"));
  const db = new Db(dir);
  db.putProject(project("pa", "org/a"));
  db.putProject(project("pb", "org/b"));
  db.putThread(thread("ta", "pa"));
  db.putThread(thread("tb", "pb"));
  const engine = new Engine(db, { ...MACHINE }, { spawn: autoReply(fakeCli()), extensionsDir: join(dir, "extensions") });
  const write = (name: string, manifest: Record<string, unknown>, files: Record<string, string> = {}) => {
    const all: Record<string, string> = { "covey-extension.json": JSON.stringify({ name, ...manifest }), ...files };
    for (const [f, text] of Object.entries(all)) {
      mkdirSync(join(dir, "extensions", name, f, ".."), { recursive: true });
      writeFileSync(join(dir, "extensions", name, f), text);
    }
  };
  const install = async (name: string, scope: Parameters<Engine["extensionSave"]>[0]["scope"]) => {
    const saved = engine.extensionSave({ name, scope, rev: null });
    return engine.extensionApprove({ name, hash: saved.hash!, rev: saved.rev }, "");
  };
  const poolA = projectPool(project("pa", "org/a"))!;
  return { dir, db, engine, write, install, poolA, cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); } };
}

const SCRIPT = `#!/bin/sh\necho ran >> clicks.log\necho "workspace open"\n`;
const MANIFEST = { actions: [{ id: "open-workspace", label: "Open the workspace", run: ["./go.sh"] }] };

test("a click runs the manifest's command once the extension is approved, and writes the journal and a note", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("acme", MANIFEST, { "go.sh": SCRIPT });
  // Not approved: the action is refused by name and nothing runs.
  const saved = s.engine.extensionSave({ name: "acme", scope: { kind: "covey" }, rev: null });
  await assert.rejects(s.engine.runActionLink("ta", "open-workspace"), /does not run/);
  assert.equal(existsSync(join(s.dir, "extensions", ".data", "acme", "clicks.log")), false);
  await s.engine.extensionApprove({ name: "acme", hash: saved.hash!, rev: saved.rev }, "");
  const out = await s.engine.runActionLink("ta", "open-workspace");
  assert.equal(out.extension, "acme");
  assert.equal(out.output, "workspace open");
  assert.equal(readFileSync(join(s.dir, "extensions", ".data", "acme", "clicks.log"), "utf8").trim(), "ran");
  await settle();
  const row = s.db.listEvents({ thread: "ta", kind: "action.clicked" }).at(0)!;
  assert.deepEqual(row.event.data, { extension: "acme", action: "open-workspace", label: "Open the workspace" });
});

test("the reply names an id only: an unknown id, another project's action and an unsafe id run nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("acme", MANIFEST, { "go.sh": SCRIPT });
  await s.install("acme", { kind: "project", pool: s.poolA });
  await assert.rejects(s.engine.runActionLink("ta", "rm -rf /"), /no approved extension/);
  await assert.rejects(s.engine.runActionLink("ta", "other"), /no approved extension/);
  await assert.rejects(s.engine.runActionLink("tb", "open-workspace"), /no approved extension/);
  assert.equal(existsSync(join(s.dir, "extensions", ".data", "acme", "clicks.log")), false);
});

test("an id two extensions define runs neither", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("one", MANIFEST, { "go.sh": SCRIPT });
  s.write("two", MANIFEST, { "go.sh": SCRIPT });
  await s.install("one", { kind: "covey" });
  await s.install("two", { kind: "covey" });
  await assert.rejects(s.engine.runActionLink("ta", "open-workspace"), /one and two/);
});

test("a changed file suspends the action, and a failing command is a warning and an error", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("acme", { actions: [{ id: "boom", label: "Boom", run: ["./fail.sh"] }] }, { "fail.sh": "#!/bin/sh\necho nope >&2\nexit 3\n" });
  await s.install("acme", { kind: "covey" });
  await assert.rejects(s.engine.runActionLink("ta", "boom"), /Boom failed/);
  writeFileSync(join(s.dir, "extensions", "acme", "fail.sh"), "#!/bin/sh\necho changed\n");
  await assert.rejects(s.engine.runActionLink("ta", "boom"), /does not run/);
});

test("an archived thread runs no action", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("acme", MANIFEST, { "go.sh": SCRIPT });
  await s.install("acme", { kind: "covey" });
  s.db.putThread({ ...s.db.getThread("ta")!, archivedAt: NOW } as Thread);
  await assert.rejects(s.engine.runActionLink("ta", "open-workspace"), /not here/);
});

test("an action of an extension that is switched off says to switch it on, not to approve it", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("acme", MANIFEST, { "go.sh": SCRIPT });
  await s.install("acme", { kind: "covey" });
  s.engine.extensionDisable({ name: "acme" });
  await assert.rejects(s.engine.runActionLink("ta", "open-workspace"), (e: Error) => /acme is disabled/.test(e.message) && /extension enable acme/.test(e.message) && !/approve/.test(e.message));
  assert.equal(existsSync(join(s.dir, "extensions", ".data", "acme", "clicks.log")), false);
});
