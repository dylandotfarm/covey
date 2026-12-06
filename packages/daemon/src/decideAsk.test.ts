/**
 * `decision.ask` (#313): the primitive an extension command or an agent uses
 * to ask the machine's decision model. The daemon holds the key; the caller
 * gets typed answers, read against the threshold, and never the key.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import { autoReply, fakeCli } from "./claudeFake.js";

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

const KEY = "sk-test-0123456789abcdef";

function setup(t: { after(f: () => void): void }, answer: (body: Record<string, unknown>) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), "covey-decide-"));
  const db = new Db(dir);
  db.putProject({ id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: "github.com/o/r", defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" } as Project);
  db.putThread({
    id: "t1", projectId: "p1", title: "t1", provider: "claude", sessionId: "s", model: null, status: "idle", worktreePath: dir, branch: "b",
    pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null, pinnedAt: null, movedTo: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as Thread);
  const seen: { auth: string | null; body: Record<string, unknown> }[] = [];
  const fetcher = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    seen.push({ auth: new Headers(init.headers).get("authorization"), body });
    return new Response(JSON.stringify(answer(body)));
  }) as unknown as typeof fetch;
  const logs: string[] = [];
  const engine = new Engine(db, { ...MACHINE, settings: { ...MACHINE.settings } }, { spawn: autoReply(fakeCli()), decisionFetch: fetcher, log: (m) => logs.push(m) });
  t.after(() => { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  engine.machine.settings.decisions = { provider: "typesafe", baseUrl: "http://model.test", model: "jev-latest", secret: "JEV_API_KEY" } as never;
  return { db, engine, seen, logs };
}

const QUESTIONS = {
  action: { type: "choice", instructions: "Merge now?", criteria: { do: "merge", wake: "wake the author" } },
  risky: { type: "noul", instructions: "Is it risky?" },
  size: { type: "score", instructions: "How big?", criteria: ["tiny", "medium", "huge"] },
};

const JEV = {
  model: "jev-1.14.0",
  answers: {
    action: { type: "choice", choice: "do", confidence: 0.2, probabilities: { do: 0.6, wake: 0.4 } },
    risky: { type: "noul", noul: 0.06 },
    size: { type: "score", score: 0.5, confidence: 0.72, probabilities: { 0: 0.1, 1: 0.8, 2: 0.1 } },
  },
};

test("the daemon asks with the key it holds, and reads each answer against the threshold", async (t) => {
  const s = setup(t, () => JEV);
  s.db.putSecret("project", "p1", "JEV_API_KEY", KEY, "2026-01-01T00:00:00Z");
  const r = await s.engine.decisionAsk("t1", { behind: 3 }, QUESTIONS);
  assert.equal(s.seen[0]!.auth, `Bearer ${KEY}`, "the key of the caller's project");
  assert.deepEqual(s.seen[0]!.body.state, { behind: 3 });
  assert.equal(r.model, "jev-latest");
  assert.equal(r.threshold, 0.7);
  assert.deepEqual(r.answers.action, { type: "choice", choice: "do", p: 0.6, sure: false, probabilities: { do: 0.6, wake: 0.4 } }, "the probability, never the margin");
  assert.deepEqual(r.answers.risky, { type: "noul", noul: 0.06, p: 0.94, sure: true }, "a noul near 0 is a sure no");
  const size = r.answers.size;
  assert.equal(size?.type === "score" ? size.level : null, "medium");
  assert.equal(r.answers.size?.p, 0.8);
  assert.ok(!JSON.stringify(r).includes(KEY), "the answer never holds the key");
  assert.ok(!s.logs.join("\n").includes(KEY), "the log never holds the key");
});

test("the threshold is the machine's", async (t) => {
  const s = setup(t, () => JEV);
  s.engine.machine.settings.decisions!.threshold = 0.55;
  s.db.putSecret("machine", "", "JEV_API_KEY", KEY, "2026-01-01T00:00:00Z");
  const r = await s.engine.decisionAsk("", {}, { action: QUESTIONS.action });
  assert.equal(r.answers.action!.sure, true);
});

test("every refusal names its cause", async (t) => {
  const s = setup(t, () => JEV);
  await assert.rejects(s.engine.decisionAsk("t1", {}, QUESTIONS), /the key JEV_API_KEY is not set on this machine or on this thread's project/);
  s.db.putSecret("machine", "", "JEV_API_KEY", KEY, "2026-01-01T00:00:00Z");
  await assert.rejects(s.engine.decisionAsk("t1", {}, { q: { type: "guess", instructions: "x" } }), /the question q has the type "guess"; the types are noul, choice and score/);
  await assert.rejects(s.engine.decisionAsk("t1", {}, { q: { type: "score", instructions: "x", criteria: ["one"] } }), /a list of two levels or more/);
  await assert.rejects(s.engine.decisionAsk("t1", undefined, QUESTIONS), /no "state"/);
  s.engine.machine.settings.decisions = null;
  await assert.rejects(s.engine.decisionAsk("t1", {}, QUESTIONS), /this machine has no decision model/);
  assert.equal(s.seen.length, 0, "no refusal reached the host");
});

test("an answer that does not fit the questions is a failure, and the key is not in it", async (t) => {
  const s = setup(t, () => ({ answers: { action: { type: "choice", choice: "maybe" } } }));
  s.db.putSecret("machine", "", "JEV_API_KEY", KEY, "2026-01-01T00:00:00Z");
  await assert.rejects(s.engine.decisionAsk("t1", {}, QUESTIONS), (e: Error) => /does not fit the questions/.test(e.message) && !e.message.includes(KEY));
});
