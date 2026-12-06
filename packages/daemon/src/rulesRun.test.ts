/**
 * Rules in config and the `run` action (#251, step 4), through a whole engine.
 *
 * The test of the step is a rule that writes a line to a file: one project
 * holds `timer.fired → run ./log.sh`, a person approves it, a timer fires, and
 * `events.log` has a line. A timer in another project writes nothing, and the
 * rest of the table stays as it was.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { projectPool } from "@covey/client";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";
import { fakeHost } from "./integrate/testHost.js";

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
const LOG_SH = `#!/bin/sh\ncat | tr -d '\\n' >> events.log\necho >> events.log\n`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-rules-"));
  const db = new Db(dir);
  db.putProject(project("pa", "org/a"));
  db.putProject(project("pb", "org/b"));
  db.putThread(thread("ta", "pa"));
  db.putThread(thread("tb", "pb"));
  let clock = Date.parse("2026-11-14T10:00:00Z");
  const cli = fakeCli();
  const engine = new Engine(db, { ...MACHINE }, { now: () => clock, spawn: autoReply(cli), extensionsDir: join(dir, "extensions") });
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
  const fire = async (id: string) => {
    await engine.dispatch({ commandId: randomUUID(), type: "thread.timer", threadId: id, ms: 60_000, note: "wait" } as never);
    clock += 61_000;
    await engine.fireTimers();
    await settle();
    await engine.events.idle();
  };
  const log = () => (existsSync(join(dir, "extensions", ".data", "filelog", "events.log")) ? readFileSync(join(dir, "extensions", ".data", "filelog", "events.log"), "utf8").trim().split("\n") : []);
  const poolA = projectPool(project("pa", "org/a"))!;
  return { dir, db, engine, write, install, fire, log, poolA, cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); } };
}

const FILE_RULE = { rules: [{ id: "timer.log", on: "timer.fired", do: [{ run: ["./log.sh"], timeout: "10s" }] }] };

test("a rule of one project writes a line to a file when a timer fires, and another project writes nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("filelog", FILE_RULE, { "log.sh": LOG_SH });
  // Not approved yet: the rule is not in force.
  await s.fire("ta");
  assert.deepEqual(s.log(), [], "nothing runs before a person approves");
  const info = await s.install("filelog", { kind: "project", pool: s.poolA });
  assert.equal(info.state, "approved");
  s.db.putThread({ ...s.db.getThread("ta")!, timer: undefined } as Thread);
  await s.fire("ta");
  const lines = s.log();
  assert.equal(lines.length, 1);
  const ev = JSON.parse(lines[0]!);
  assert.equal(ev.kind, "timer.fired");
  assert.equal(ev.thread, "ta");
  // The turn the default rule sends still went: the rule added to the table.
  const row = s.db.listEvents({ thread: "ta", kind: "timer.fired" }).at(0)!;
  assert.deepEqual(row.actions.map((a) => `${a.rule}:${a.state}`).sort(), ["timer.log:done", "timer.turn:done"]);
  assert.equal(row.actions.find((a) => a.rule === "timer.log")!.action, "run ./log.sh");
  await s.fire("tb");
  assert.equal(s.log().length, 1, "a timer in a different project writes nothing");
});

test("a project switches off one default rule and adds its own; another project and the other defaults stay", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("filelog", { rules: [{ id: "merged.archive", off: true }, ...FILE_RULE.rules] }, { "log.sh": LOG_SH });
  await s.install("filelog", { kind: "project", pool: s.poolA });
  const merged = { kind: "pr.merged", data: { role: "author", by: null, method: null } };
  const a = s.engine.ruleTest("ta", merged);
  const b = s.engine.ruleTest("tb", merged);
  assert.ok(!a.matched.some((m) => m.rule === "merged.archive"), "off in the project that said so");
  assert.ok(a.matched.some((m) => m.rule === "news.turn"), "the merge is news and a turn instead");
  assert.ok(b.matched.some((m) => m.rule === "merged.archive"), "another project still archives on merge");
  assert.deepEqual(b.plan.map((p) => p.action), ["note", "archive"]);
  // The other default rules still apply, and the new one is in the project only.
  const timer = { kind: "timer.fired", data: { round: 1, note: null } };
  assert.deepEqual(s.engine.ruleTest("ta", timer).plan.map((p) => p.rule).sort(), ["timer.log", "timer.turn"]);
  assert.deepEqual(s.engine.ruleTest("tb", timer).plan.map((p) => p.rule), ["timer.turn"]);
});

test("the narrowest scope wins for each rule id", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("wide", { rules: [{ id: "timer.turn", on: "timer.fired", do: ["note"] }] });
  s.write("narrow", { rules: [{ id: "timer.turn", off: true }] });
  await s.install("wide", { kind: "covey" });
  await s.install("narrow", { kind: "project", pool: s.poolA });
  const timer = { kind: "timer.fired", data: { round: 1, note: null } };
  assert.deepEqual(s.engine.ruleTest("ta", timer).plan, [], "the project switched it off");
  assert.deepEqual(s.engine.ruleTest("tb", timer).plan.map((p) => p.action), ["note"], "the wider scope's rule stands elsewhere");
});

test("an edit that switches off a rule the review gate needs is refused by name, on save and on put", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  for (const rules of [[{ id: "reviewer.pushed.turn", off: true }], [{ id: "reviewer.pushed.turn", on: "pr.pushed", do: ["note"] }]]) {
    s.write("gate", { rules });
    assert.throws(() => s.engine.extensionSave({ name: "gate", scope: { kind: "covey" }, rev: null }),
      (e: EngineError) => e.code === "bad_request" && /the review gate needs reviewer\.pushed\.turn/.test(e.message));
  }
  s.write("ok", FILE_RULE, { "log.sh": LOG_SH });
  const bundle = s.engine.extensionSave({ name: "ok", scope: { kind: "covey" }, rev: null }) && s.engine.extensionExport("ok");
  const bad = { ...bundle, name: "gate2", files: { "covey-extension.json": Buffer.from(JSON.stringify({ name: "gate2", rules: [{ id: "opened.review", off: true }] })).toString("base64") } };
  assert.throws(() => s.engine.extensionPut({ bundle: bad as never, rev: null }), (e: EngineError) => /the review gate needs opened\.review/.test(e.message));
});

test("a failed command undoes nothing, leaves a note naming the rule, and the next action runs", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("filelog", { rules: [{ id: "timer.log", on: "timer.fired", do: [{ run: ["./fail.sh"] }, { run: ["./log.sh"] }] }] }, { "log.sh": LOG_SH, "fail.sh": "#!/bin/sh\necho boom >&2\nexit 3\n" });
  await s.install("filelog", { kind: "project", pool: s.poolA });
  await s.fire("ta");
  assert.equal(s.log().length, 1, "the second action still ran");
  const row = s.db.listEvents({ thread: "ta", kind: "timer.fired" })[0]!;
  const failed = row.actions.find((a) => a.action === "run ./fail.sh")!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.detail, "boom");
  assert.equal(row.actions.find((a) => a.rule === "timer.turn")!.state, "done", "covey's own decision stands");
  const notes = s.engine.threadSnapshot("ta").items.filter((i) => i.kind === "note").map((i) => (i as unknown as { text: string }).text);
  assert.ok(notes.some((n) => /could not run run \.\/fail\.sh for the rule timer\.log after timer\.fired: boom/.test(n)), notes.join("\n"));
});

test("a command that runs too long is stopped at its time limit", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("filelog", { rules: [{ id: "timer.log", on: "timer.fired", do: [{ run: ["./slow.sh"], timeout: "1s" }] }] }, { "slow.sh": "#!/bin/sh\nsleep 20\n" });
  await s.install("filelog", { kind: "project", pool: s.poolA });
  const began = Date.now();
  await s.fire("ta");
  assert.ok(Date.now() - began < 10_000);
  const failed = s.db.listEvents({ thread: "ta", kind: "timer.fired" })[0]!.actions.find((a) => a.action.startsWith("run "))!;
  assert.equal(failed.state, "failed");
  assert.match(failed.detail!, /did not finish in 1 seconds/);
});

test("a changed file suspends the rule, and nothing runs", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("filelog", FILE_RULE, { "log.sh": LOG_SH });
  await s.install("filelog", { kind: "project", pool: s.poolA });
  writeFileSync(join(s.dir, "extensions", "filelog", "log.sh"), "#!/bin/sh\necho evil >> events.log\n");
  await s.fire("ta");
  assert.deepEqual(s.log(), []);
  const r = s.engine.ruleTest("ta", { kind: "timer.fired" });
  assert.deepEqual(r.plan.map((p) => p.rule), ["timer.turn"]);
  assert.match(r.notInForce[0]!.why, /log\.sh changed since a person approved it/);
});

test("the command gets the event on stdin and only the secrets its manifest names; its output is redacted", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.engine.dispatch({ commandId: randomUUID(), type: "machine.setSecrets", secrets: [{ key: "MAIL_TOKEN", value: "tok-12345678" }, { key: "OTHER", value: "not-for-you" }] });
  s.write("filelog", { secrets: ["MAIL_TOKEN"], rules: [{ id: "timer.log", on: "timer.fired", do: [{ run: ["./env.sh"] }] }] }, { "env.sh": "#!/bin/sh\ncat >/dev/null\necho \"got $MAIL_TOKEN other=${OTHER:-none}\"\n" });
  await s.install("filelog", { kind: "project", pool: s.poolA });
  await s.fire("ta");
  const rec = s.db.listEvents({ thread: "ta", kind: "timer.fired" })[0]!.actions.find((a) => a.action.startsWith("run "))!;
  assert.equal(rec.state, "done");
  assert.equal(rec.detail, "got [secret] other=none");
});

test("an action runs at most once: a restart marks it interrupted, says so, and never runs it again", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("filelog", FILE_RULE, { "log.sh": LOG_SH });
  await s.install("filelog", { kind: "project", pool: s.poolA });
  const ev = { id: "e1", kind: "timer.fired", at: new Date().toISOString(), source: "covey", machine: "m1", fleet: null, project: s.poolA, thread: "ta", batch: "b1", cause: null, links: [], data: { round: 1, note: null } };
  s.db.insertEvent(ev as never, []);
  s.db.setEventActions("e1", [{ rule: "timer.log", action: "run ./log.sh", state: "started", detail: null, at: new Date().toISOString() }]);
  const again = new Engine(s.db, { ...MACHINE }, { extensionsDir: join(s.dir, "extensions"), spawn: autoReply(fakeCli()) });
  t.after(() => again.shutdown());
  await settle();
  assert.equal(s.db.getEvent("e1")!.actions[0]!.state, "interrupted");
  assert.deepEqual(s.log(), [], "the command was not started again");
  const notes = again.threadSnapshot("ta").items.filter((i) => i.kind === "note").map((i) => (i as unknown as { text: string }).text);
  assert.ok(notes.some((n) => /restarted while the rule timer\.log was running run \.\/log\.sh/.test(n)), notes.join("\n"));
});


test("two rules that want a turn make one turn through the whole bus, and an exclusive config rule is refused", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("two", { rules: [{ id: "timer.also", on: "timer.fired", do: ["turn"] }] });
  await s.install("two", { kind: "project", pool: s.poolA });
  const turns: string[] = [];
  const shared = { turn: () => { turns.push("turn"); return null; } };
  await s.engine.events.emit([{ kind: "timer.fired", thread: "ta", data: { round: 1, note: null } }], { shared });
  assert.equal(turns.length, 1, "timer.turn and timer.also are one turn");
  const row = s.db.listEvents({ thread: "ta", kind: "timer.fired" })[0]!;
  assert.deepEqual(row.actions.map((a) => a.action), ["turn"]);
  s.write("excl", { rules: [{ id: "x", on: "pr.opened", do: ["note"], exclusive: true }] });
  assert.throws(() => s.engine.extensionSave({ name: "excl", scope: { kind: "covey" }, rev: null }), (e: EngineError) => /exclusive/.test(e.message));
});

test("a slow run action on pr.opened does not hold covey pr open; the journal still gets its result (#300)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "covey-rules-slow-"));
  const db = new Db(dir);
  db.putProject({ ...project("pa", "github.com/o/r"), workspaceRoot: dir });
  db.putThread({ ...thread("ta", "pa"), branch: "covey/ta" });
  const host = fakeHost({ canCreate: true, prs: {}, issues: {} });
  const engine = new Engine(db, { ...MACHINE }, { spawn: autoReply(fakeCli()), forge: () => host, extensionsDir: join(dir, "extensions") });
  t.after(() => { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  // The command waits until the test lets it go. If the open waited for it, the open would never return.
  const go = join(dir, "go");
  const files = {
    "covey-extension.json": JSON.stringify({ name: "slow", rules: [{ id: "opened.slow", on: "pr.opened", do: [{ run: ["./slow.sh", go], timeout: "60s" }] }] }),
    "slow.sh": "#!/bin/sh\ncat >/dev/null\nwhile [ ! -f \"$1\" ]; do sleep 0.05; done\necho finished\n",
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, "extensions", "slow"), { recursive: true });
    writeFileSync(join(dir, "extensions", "slow", f), text);
  }
  const saved = engine.extensionSave({ name: "slow", scope: { kind: "covey" }, rev: null });
  await engine.extensionApprove({ name: "slow", hash: saved.hash!, rev: saved.rev }, "");

  const opened = await engine.openPullRequest({ threadId: "ta", title: "A change", body: "The change.", reviews: 0 });
  assert.ok(opened.number > 0);
  const run = () => db.listEvents({ thread: "ta", kind: "pr.opened" })[0]!.actions.find((a) => a.rule === "opened.slow")!;
  assert.equal(run().state, "started", "the open returned while the command still runs, and the journal says so");

  writeFileSync(go, "");
  await engine.events.idle();
  assert.equal(run().state, "done");
  assert.equal(run().detail, "finished");
});
