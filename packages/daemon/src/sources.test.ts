/**
 * Sources, the owner machine, the key and the `newThread` action (#248, step
 * 5), through a whole engine.
 *
 * The test is not Jira. It is a source that watches a folder: `./sources/files.sh`
 * prints one event for each file in the folder, with the file name as its key.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { sourceNotes } from "@covey/client";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";

const NOW = "2026-01-01T00:00:00Z";
const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};
const LOG_SH = `#!/bin/sh\ncat | tr -d '\\n' >> events.log\necho >> events.log\n`;
/** One event for each file of the folder in $1, the name as the key and the text as the brief. Text with no quote in it. */
const FILES_SH = `#!/bin/sh
sep=''
printf '['
for f in "$1"/*; do
  [ -f "$f" ] || continue
  n=$(basename "$f")
  printf '%s{"kind":"new","key":"%s","data":{"name":"%s","brief":"%s"}}' "$sep" "$n" "$n" "$(cat "$f")"
  sep=','
done
printf ']'
`;

function setup(manifestExtra: Record<string, unknown> = {}, rules: unknown[] = [{ id: "new.log", on: "files.new", do: [{ run: ["./log.sh"], timeout: "10s" }] }], opts: { backfill?: boolean; existing?: Record<string, string>; machine?: Partial<MachineInfo> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "covey-sources-"));
  const folder = join(dir, "folder");
  mkdirSync(folder);
  for (const [n, text] of Object.entries(opts.existing ?? {})) writeFileSync(join(folder, n), text);
  const db = new Db(dir);
  const notes: Project = { id: "pnotes", title: "notes", kind: "local", localId: "notes", workspaceRoot: join(dir, "notes"), defaultModel: null, createdAt: NOW, updatedAt: NOW } as Project;
  mkdirSync(notes.workspaceRoot, { recursive: true });
  db.putProject(notes);
  let clock = Date.parse("2026-11-14T10:00:00Z");
  const boot = (d: Db) => new Engine(d, { ...MACHINE, ...opts.machine }, { now: () => clock, spawn: autoReply(fakeCli()), extensionsDir: join(dir, "extensions") });
  let engine = boot(db);
  const manifest = { name: "files", sources: [{ id: "files", run: ["./sources/files.sh", folder], every: "1m", ...(opts.backfill ? { backfill: true } : {}) }], rules, ...manifestExtra };
  const files: Record<string, string> = { "covey-extension.json": JSON.stringify(manifest), "sources/files.sh": FILES_SH, "log.sh": LOG_SH };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, "extensions", "files", f, ".."), { recursive: true });
    writeFileSync(join(dir, "extensions", "files", f), text);
  }
  const install = async () => {
    const saved = engine.extensionSave({ name: "files", scope: { kind: "covey" }, rev: null });
    return engine.extensionApprove({ name: "files", hash: saved.hash!, rev: saved.rev }, "");
  };
  /** One tick of the watch, a little over the interval after the last. */
  const tick = async () => { clock += 61_000; const ran = await engine.fireSources(); await settle(); return ran; };
  const log = () => (existsSync(join(dir, "extensions", ".data", "files", "events.log")) ? readFileSync(join(dir, "extensions", ".data", "files", "events.log"), "utf8").trim().split("\n") : []);
  const drop = (name: string, text = "hello") => writeFileSync(join(folder, name), text);
  return {
    dir, db, install, tick, log, drop, folder,
    get engine() { return engine; },
    restart: () => { engine.shutdown(); const d2 = new Db(dir); engine = boot(d2); return d2; },
    cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("a source runs on the tick; a file makes one line, once, also after a restart; the first run emits nothing", async (t) => {
  const s = setup(undefined, undefined, { existing: { "old.txt": "already here" } });
  t.after(s.cleanup);
  assert.equal((await s.tick()).length, 0, "an extension nobody approved runs nothing");
  assert.equal((await s.install()).state, "approved");
  assert.deepEqual(await s.tick(), ["files/files"]);
  assert.deepEqual(s.log(), [], "the first run records its keys and emits nothing");
  assert.equal(s.db.listEvents({ kind: "files.new" }).length, 0);
  s.drop("a.txt", "buy milk");
  assert.deepEqual(await s.tick(), ["files/files"]);
  assert.equal(s.log().length, 1, "a line appears");
  const ev = JSON.parse(s.log()[0]!);
  assert.equal(ev.kind, "files.new");
  assert.equal(ev.source, "files");
  assert.equal(ev.key, "a.txt");
  assert.equal(ev.data.brief, "buy milk");
  assert.deepEqual(await s.tick(), ["files/files"]);
  assert.equal(s.log().length, 1, "the same file on the next run adds nothing");
  // A restart keeps the keys: the database holds them.
  s.restart();
  await s.tick();
  assert.equal(s.log().length, 1, "and nothing after a restart either");
  s.drop("b.txt", "second");
  await s.tick();
  assert.equal(s.log().length, 2, "a new file still makes a line");
  const row = s.db.listEvents({ kind: "files.new" }).at(0)!;
  assert.equal(row.event.thread, "");
  assert.deepEqual(row.actions.map((a) => `${a.rule}:${a.state}`), ["new.log:done"]);
});

test("a source waits for its interval", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  s.drop("a.txt");
  assert.deepEqual(await s.engine.fireSources(), [], "no time has passed");
  assert.equal(s.log().length, 0);
});

test("backfill: true makes an event for everything the first run prints", async (t) => {
  const s = setup(undefined, undefined, { backfill: true, existing: { "a.txt": "one", "b.txt": "two" } });
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  assert.equal(s.log().length, 2);
  await s.tick();
  assert.equal(s.log().length, 2);
});

test("newThread makes a thread in the named project whose first message is the file's text", async (t) => {
  const s = setup(undefined, [{ id: "new.thread", on: "files.new", do: [{ newThread: { project: "notes" } }] }]);
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  const before = s.db.listThreads().length;
  s.drop("todo.txt", "water the plants");
  await s.tick();
  const made = s.db.listThreads().filter((th: Thread) => th.projectId === "pnotes");
  assert.equal(s.db.listThreads().length, before + 1);
  assert.equal(made.length, 1);
  const first = s.db.listItems(made[0]!.id).items.find((i) => i.kind === "user") as unknown as { text: string };
  assert.equal(first.text, "water the plants");
  await s.tick();
  assert.equal(s.db.listThreads().length, before + 1, "the same file makes no second thread");
  const rec = s.db.listEvents({ kind: "files.new" })[0]!.actions[0]!;
  assert.equal(rec.state, "done");
  assert.equal(rec.action, "newThread notes");
});

test("a newThread that cannot be done is a failed action with a note on the source's row, and not a silent drop", async (t) => {
  const s = setup(undefined, [
    { id: "elsewhere", on: "files.new", do: [{ newThread: { project: "notes", machine: "far-away-box" } }] },
    { id: "nowhere", on: "files.new", do: [{ newThread: { project: "no such project" } }] },
  ]);
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  s.drop("a.txt", "hello");
  await s.tick();
  const actions = s.db.listEvents({ kind: "files.new" })[0]!.actions;
  const failed = actions.filter((a) => a.state === "failed");
  assert.equal(failed.length, 2);
  assert.match(failed.find((a) => a.rule === "elsewhere")!.detail!, /names the machine far-away-box, and this is test/);
  assert.match(failed.find((a) => a.rule === "nowhere")!.detail!, /holds no project named no such project/);
  assert.equal(s.db.listThreads().length, 0);
  const info = s.engine.extensions.get("files");
  assert.match(info.sources![0]!.notice!, /could not run newThread/);
});

test("an event with no brief fails by name", async (t) => {
  const s = setup(undefined, [{ id: "new.thread", on: "files.new", do: [{ newThread: { project: "notes" } }] }]);
  t.after(s.cleanup);
  writeFileSync(join(s.dir, "extensions", "files", "sources", "files.sh"), "#!/bin/sh\nprintf '[{\"kind\":\"new\",\"key\":\"%s\"}]' \"$(ls \"$1\" | wc -l)\"\n");
  await s.install();
  await s.tick();
  s.drop("a.txt");
  await s.tick();
  const rec = s.db.listEvents({ kind: "files.new" })[0]!.actions[0]!;
  assert.equal(rec.state, "failed");
  assert.match(rec.detail!, /carries no data\.brief/);
});

test("a machine that is not the owner does not run the source, and its row says where it runs", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.install();
  const info = s.engine.extensions.setOwner("files", { id: "m2", name: "box" }, new Date().toISOString());
  assert.equal(info.sources![0]!.state, "elsewhere");
  assert.match(info.sources![0]!.reason!, /runs on box/);
  s.drop("a.txt");
  assert.deepEqual(await s.tick(), []);
  assert.deepEqual(await s.tick(), []);
  assert.equal(s.log().length, 0);
  assert.equal(s.db.getSourceState("files", "files"), null, "it keeps no record of a source it does not run");
});

test("an owner that is away: nothing runs here, and the clients' row says so", () => {
  const ext = { name: "files", scope: { kind: "covey" as const }, rev: 1, hash: "h", state: "approved" as const, owner: { id: "m2", name: "box" }, sources: ["files"] };
  const here = { machine: "a", id: "m1", name: "test", extensions: [ext] };
  assert.deepEqual(sourceNotes(here, [here, { machine: "b", id: "m2", name: "box", extensions: [ext] }]), ["files runs on box"]);
  assert.deepEqual(sourceNotes(here, [here, { machine: "b", id: "m2", name: "box", away: true, extensions: [ext] }]), ["files runs on box, which is away: its source does not run"]);
  assert.deepEqual(sourceNotes(here, [here]), ["files runs on box, which is away: its source does not run"], "an owner nobody has heard from is away too");
  assert.deepEqual(sourceNotes({ ...here, id: "m2" }, [{ ...here, id: "m2" }]), [], "the owner says nothing about itself");
});

test("moving the owner is a command that empties the record; the new owner's first run emits nothing", async (t) => {
  const s = setup(undefined, undefined, { existing: { "old.txt": "x" } });
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  assert.ok(s.db.getSourceState("files", "files")?.firstDone);
  s.engine.extensionSetOwner({ name: "files", owner: { id: "m2", name: "box" } });
  assert.equal(s.db.getSourceState("files", "files"), null);
  s.engine.extensionSetOwner({ name: "files", owner: { id: "m1", name: "test" } });
  await s.tick();
  assert.equal(s.log().length, 0, "back as owner, the first run records and emits nothing");
});

test("a source that prints a wrong event is refused by name, and nothing is taken from the run", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  writeFileSync(join(s.dir, "extensions", "files", "sources", "files.sh"), `#!/bin/sh\nprintf '[{"kind":"new","key":"a"},{"kind":"new","key":"","extra":1}]'\n`);
  await s.install();
  await s.tick();
  const info = s.engine.extensions.get("files");
  assert.equal(info.sources![0]!.state, "failed");
  assert.match(info.sources![0]!.reason!, /event 1: "extra" is not a field of an event/);
  assert.equal(s.db.seenKeys("files", "files", ["a"]).size, 0, "no key was written down");
  assert.equal(s.db.getSourceState("files", "files")!.firstDone, false);
});

test("a source command that fails or runs too long fails its row and the next run goes on", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  writeFileSync(join(s.dir, "extensions", "files", "sources", "files.sh"), "#!/bin/sh\necho 'jira said no' >&2\nexit 2\n");
  await s.install();
  await s.tick();
  const st = s.engine.extensions.get("files").sources![0]!;
  assert.equal(st.state, "failed");
  assert.equal(st.reason, "jira said no");
});

test("a rule on a kind that looks like a typo of a covey kind is refused", () => {
  const s = setup(undefined, [{ id: "typo", on: "pr.mergd", do: ["note"] }]);
  try {
    assert.throws(() => s.engine.extensionSave({ name: "files", scope: { kind: "covey" }, rev: null }), (e: EngineError) => /needs "on"/.test(e.message));
  } finally { s.cleanup(); }
});

test("covey rule test shows a source event, in the scope of its extension", async (t) => {
  const s = setup(undefined, [{ id: "new.thread", on: "files.new", do: [{ newThread: { project: "notes" } }, { run: ["./log.sh"] }] }]);
  t.after(s.cleanup);
  s.db.putThread({ id: "t1", projectId: "pnotes", title: "t", provider: "claude", sessionId: "s", model: null, permissionMode: "default", branch: null, worktreePath: null, status: "idle", lastError: null, pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null, pinnedAt: null, movedTo: null, createdAt: NOW, updatedAt: NOW } as Thread);
  await s.install();
  const r = s.engine.ruleTest("t1", { kind: "files.new", data: { brief: "x" } });
  assert.deepEqual(r.plan.map((p) => p.action), ["newThread notes", "run ./log.sh"]);
  assert.deepEqual(r.matched.map((m) => m.rule), ["new.thread"]);
  assert.match(r.from!, /a source of the extension files/);
  assert.throws(() => s.engine.ruleTest("t1", { kind: "nonsense" }), (e: EngineError) => /not an event kind/.test(e.message));
});

test("approval is asked about the sources: where they run, how often, and what the first run does", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const saved = s.engine.extensionSave({ name: "files", scope: { kind: "covey" }, rev: null });
  const q = s.engine.extensions.describeApproval("files", saved.hash!, saved.rev);
  assert.match(q, /runs this source on one machine only, test/);
  assert.match(q, /every 1m/);
  assert.match(q, /records what it prints and makes no event/);
  assert.match(q, /starts a thread|runs `\.\/log\.sh`/);
});

test("an extension cannot be named for a covey event kind, and a source event never matches a covey kind", async (t) => {
  const { extensionNameError } = await import("@covey/protocol");
  const { matches } = await import("./rules.js");
  assert.match(extensionNameError("pr")!, /first word of covey's own event kinds/);
  assert.equal(extensionNameError("files"), null);
  // Every kind of covey's holds its first word, also the kinds added after sources.
  const { COVEY_EVENT_KINDS } = await import("@covey/protocol");
  for (const k of COVEY_EVENT_KINDS) assert.match(extensionNameError(k.split(".")[0]!)!, /first word of covey's own event kinds/, k);
  const clicked = { id: "e", kind: "action.clicked", source: "action", sourceId: "s", key: "k", thread: "", data: {} } as never;
  assert.equal(matches({ id: "x", on: "action.clicked", do: ["note"] }, clicked), false);
  const forged = { id: "e", kind: "pr.ready", source: "pr", sourceId: "s", key: "k", thread: "", data: { policy: "auto" } } as never;
  assert.equal(matches({ id: "ready.merge", on: "pr.ready", match: { policy: "auto" }, do: ["merge"] }, forged), false);
});

test("a rule on a source event cannot name a built-in action", () => {
  const s = setup(undefined, [{ id: "x", on: "files.new", do: ["turn"] }]);
  try {
    assert.throws(() => s.engine.extensionSave({ name: "files", scope: { kind: "covey" }, rev: null }), (e: EngineError) => /has no thread, so the action "turn"/.test(e.message));
  } finally { s.cleanup(); }
});

test("one batch starts at most 20 threads, and the note says how many were skipped", async (t) => {
  const s = setup(undefined, [{ id: "new.thread", on: "files.new", do: [{ newThread: { project: "notes" } }] }], { backfill: true });
  t.after(s.cleanup);
  for (let i = 0; i < 25; i++) s.drop(`f${i}.txt`, `task ${i}`);
  await s.install();
  await s.tick();
  assert.equal(s.db.listThreads().length, 20);
  assert.match(s.engine.extensions.get("files").sources![0]!.notice!, /5 more were not started/);
});
