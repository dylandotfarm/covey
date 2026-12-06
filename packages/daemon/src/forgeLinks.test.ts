/**
 * The project a client reads carries the links of its forge (#282): in the
 * snapshot, and on every `project.upserted`. The row in the database does not.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MachineInfo, Project, ShellEvent } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};
const NOW = "2026-01-01T00:00:00Z";

test("a project on GitHub is sent with the issue address, and a project of the local forge with none", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "covey-forgelinks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new Db(dir);
  db.putProject({ id: "gh", title: "gh", workspaceRoot: dir, kind: "clone", remoteUrl: "https://github.com/o/r.git", repositoryIdentity: "github.com/o/r", defaultModel: null, createdAt: NOW, updatedAt: NOW } as Project);
  db.putProject({ id: "disk", title: "disk", workspaceRoot: dir, kind: "clone", remoteUrl: "/srv/git/app.git", repositoryIdentity: "/srv/git/app", defaultModel: null, createdAt: NOW, updatedAt: NOW } as Project);
  const engine = new Engine(db, { ...MACHINE, extensions: [] }, { extensionsDir: join(dir, "extensions") });

  const sent = new Map(engine.shellSnapshot().projects.map((p) => [p.id, p.links]));
  assert.deepEqual(sent.get("gh"), { issue: "https://github.com/o/r/issues/{n}" });
  assert.equal(sent.get("disk"), undefined, "the local forge has no web address, so #N there opens nothing");

  const events: ShellEvent[] = [];
  engine.onShell((e) => events.push(e));
  await engine.dispatch({ commandId: randomUUID(), type: "project.update", projectId: "gh", title: "renamed" });
  await new Promise((r) => setTimeout(r, 0));
  const up = events.find((e) => e.kind === "project.upserted");
  assert.ok(up && up.kind === "project.upserted");
  assert.deepEqual(up.project.links, { issue: "https://github.com/o/r/issues/{n}" });
  assert.equal(db.getProject("gh")!.links, undefined, "the links are worked out as the project is sent, and never stored on the row");
});
