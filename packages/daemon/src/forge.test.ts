/**
 * The engine reaches a project's forge in one place (#251).
 *
 * A run's issues and a member's pull request used to call `gh` straight from
 * the engine, around the seam every other read went through. These tests
 * prove both now go through the forge the engine picks, so a fake answers
 * and nothing reaches GitHub.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CommandEnvelope, MachineInfo } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import type { ForgeKind } from "./integrate/forge.js";
import { fakeHost } from "./integrate/testHost.js";
import { scratchRemote } from "./scratch.js";

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp",
  daemonVersion: "0.0.1", protocolVersion: 1,
  capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

test("a run's issues and a member's pull request are read through the project's forge", async (t) => {
  const remote = await scratchRemote();
  t.after(remote.drop);
  const dir = mkdtempSync(join(tmpdir(), "covey-forge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const kinds: ForgeKind[] = [];
  const host = fakeHost({
    issues: { 4: { number: 4, title: "Four", url: "https://github.com/o/r/issues/4", state: "OPEN" } },
    prs: {},
  });
  const engine = new Engine(new Db(dir), { ...MACHINE, projectsDir: join(dir, "projects") }, {
    forge: (kind) => { kinds.push(kind); return host; },
  });
  const send = (cmd: object) => engine.dispatch({ ...cmd, commandId: randomUUID() } as CommandEnvelope);

  await send({ type: "project.create", url: remote.url });
  const p = engine.shellSnapshot().projects[0]!;

  const read = await engine.runIssues(p.id, [4, 9]);
  assert.deepEqual(read.issues.map((i) => i.number), [4]);
  assert.match(read.error!, /#9/, "a number the forge cannot read is named, and costs the others nothing");

  const threadId = randomUUID();
  await send({ type: "thread.create", projectId: p.id, threadId, sessionId: randomUUID() });
  const branch = engine.shellSnapshot().threads.find((x) => x.id === threadId)!.branch!;
  assert.equal(await engine.runPullRequest(threadId), null, "no pull request yet is an answer, not an error");

  host.options.prs![branch] = {
    number: 12, url: "https://github.com/o/r/pull/12", title: "Change", author: "tester", headRefName: branch, baseRefName: "main",
    headRefOid: "abc", state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "",
    additions: 1, deletions: 0, files: [], checks: [], reviews: [], comments: [],
  };
  assert.equal((await engine.runPullRequest(threadId))?.number, 12);

  assert.ok(kinds.length >= 3);
  // The scratch remote is a path on a disk, which has no forge behind it.
  assert.ok(kinds.every((k) => k === "local"), "a repository whose remote is a path has the local forge");
});
