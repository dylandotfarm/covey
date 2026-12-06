/**
 * Panels (#249, step 1): run, cache, refresh, the push, the owner machine and
 * the `refresh` action, through a whole engine.
 *
 * The extension is the one the issue describes. `./panel.sh` prints three rows:
 * the time, the number of files in a folder, and a status dot that is green
 * when the folder is not empty. `./sources/files.sh` prints one event for each
 * file of the folder, so a rule `files.new` then `refresh` can change the panel.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineInfo, PanelView } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

/** Three rows: the time, the number of files, and a dot that is green when the folder is not empty. */
const PANEL_SH = `#!/bin/sh
dir="$1"
n=$(find "$dir" -type f | wc -l | tr -d ' ')
if [ -f "$dir/BREAK" ]; then echo "the folder is locked: $dir" >&2; exit 3; fi
if [ "$n" -gt 0 ]; then tone=ok; else tone=idle; fi
printf '{"rows":[{"kind":"text","label":"time","text":"%s"},{"kind":"text","label":"files","text":"%s"},{"kind":"status","label":"folder","text":"%s","tone":"%s"}]}' "$(date +%H:%M:%S)" "$n" "$([ "$n" -gt 0 ] && echo "has files" || echo "empty")" "$tone"
`;
const FILES_SH = `#!/bin/sh
sep=''
printf '['
for f in "$1"/*; do
  [ -f "$f" ] || continue
  n=$(basename "$f")
  printf '%s{"kind":"new","key":"%s","data":{"name":"%s"}}' "$sep" "$n" "$n"
  sep=','
done
printf ']'
`;

function setup(manifestExtra: Record<string, unknown> = {}, machine: Partial<MachineInfo> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "covey-panels-"));
  const folder = join(dir, "folder");
  mkdirSync(folder);
  const db = new Db(dir);
  let clock = Date.parse("2026-11-14T10:00:00Z");
  const boot = (d: Db) => new Engine(d, { ...MACHINE, ...machine }, { now: () => clock, spawn: autoReply(fakeCli()), extensionsDir: join(dir, "extensions") });
  let engine = boot(db);
  const manifest = {
    name: "files",
    panels: [{ id: "files", title: "Folder", place: "sidebar", run: ["./panel.sh", folder], every: "1h" }],
    sources: [{ id: "files", run: ["./sources/files.sh", folder], every: "1m" }],
    rules: [{ id: "new.refresh", on: "files.new", do: [{ refresh: "files" }] }],
    ...manifestExtra,
  };
  const files: Record<string, string> = { "covey-extension.json": JSON.stringify(manifest), "panel.sh": PANEL_SH, "sources/files.sh": FILES_SH };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, "extensions", "files", f, ".."), { recursive: true });
    writeFileSync(join(dir, "extensions", "files", f), text);
    chmodSync(join(dir, "extensions", "files", f), 0o755);
  }
  const save = () => engine.extensionSave({ name: "files", scope: { kind: "covey" }, rev: engine.extensions.list().find((e) => e.name === "files")?.rev ?? null });
  const install = async () => {
    const saved = save();
    return engine.extensionApprove({ name: "files", hash: saved.hash!, rev: saved.rev }, "");
  };
  const view = (): PanelView => engine.panelViews().find((p) => p.id === "files")!;
  /** One watch tick, a little past the longest interval of the test. */
  const tick = async (ms = 61_000) => { clock += ms; const a = await engine.fireSources(); const b = await engine.firePanels(); await settle(); return [...a, ...b]; };
  return {
    dir, folder, save, install, view, tick,
    drop: (n: string) => writeFileSync(join(folder, n), "x"),
    get engine() { return engine; },
    restart: () => { engine.shutdown(); engine = boot(new Db(dir)); return engine; },
    cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const texts = (v: PanelView) => v.rows.map((r) => (r.kind === "text" || r.kind === "status" ? r.text : r.kind));

test("the panel runs on the tick and prints three rows: the time, the files, a dot", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.save();
  assert.deepEqual(await s.tick(), [], "an extension nobody approved runs nothing");
  assert.equal(s.view().state, "stopped");
  assert.match(s.view().reason!, /unapproved/);
  assert.equal((await s.install()).state, "approved");
  assert.equal(s.view().state, "waiting");
  assert.ok((await s.tick()).includes("files/files"));
  const v = s.view();
  assert.equal(v.state, "ok");
  assert.equal(v.rows.length, 3);
  assert.match(texts(v)[0]!, /^\d\d:\d\d:\d\d$/);
  assert.equal(texts(v)[1], "0");
  assert.deepEqual(v.rows[2], { kind: "status", label: "folder", text: "empty", tone: "idle" });
  s.drop("a.txt");
  await s.tick(3_600_000);
  assert.equal(texts(s.view())[1], "1");
  assert.deepEqual(s.view().rows[2], { kind: "status", label: "folder", text: "has files", tone: "ok" });
});

test("a failing command shows its reason in the panel, and the last good rows stay", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.install();
  s.drop("a.txt");
  await s.tick();
  assert.equal(s.view().state, "ok");
  writeFileSync(join(s.folder, "BREAK"), "x");
  // The files changed under the approved hash? No: only the folder did, and the folder is not the extension.
  await s.tick(3_600_000);
  const v = s.view();
  assert.equal(v.state, "failed");
  assert.match(v.reason!, /the folder is locked/, "the first line of stderr is the reason");
  assert.equal(v.rows.length, 3, "the last good answer is still there");
});

test("a failing command with no answer yet is a reason and no rows, never an empty state", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  // The folder is locked before the approval. The approval starts a run of its
  // own and does not wait for it, so a lock written after it could arrive after
  // that run had already answered "ok" (#299).
  writeFileSync(join(s.folder, "BREAK"), "x");
  await s.install();
  // A whole interval, so the tick runs the panel itself and waits for that run.
  // The state below is the one this run wrote, whenever the approval's run ended.
  await s.tick(3_600_000);
  const v = s.view();
  assert.equal(v.state, "failed");
  assert.deepEqual(v.rows, []);
  assert.match(v.reason!, /locked/);
});

test("an answer with one wrong row is refused by name and shows the reason", async (t) => {
  const s = setup({ panels: [{ id: "files", place: "sidebar", run: ["sh", "-c", `echo '{"rows":[{"kind":"text","text":"ok"},{"kind":"meter","value":"lots"}]}'`], every: "1m" }] });
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  assert.equal(s.view().state, "failed");
  assert.match(s.view().reason!, /files\/files: row 1: "value" of a meter is a number/);
});

test("a client that connects later gets the last answer at once, also after a restart", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.install();
  s.drop("a.txt");
  await s.tick();
  const seen: PanelView[][] = [];
  const un = s.engine.onPanels((p) => seen.push(p));
  assert.equal(s.engine.panelViews().find((p) => p.id === "files")!.rows.length, 3, "a client reads the answer the moment it connects");
  s.drop("b.txt");
  await s.tick(3_600_000);
  assert.ok(seen.length >= 1, "a change is pushed to a client already connected");
  assert.equal(texts(seen.at(-1)!.find((p) => p.id === "files")!)[1], "2");
  un();
  const e2 = s.restart();
  const v = e2.panelViews().find((p) => p.id === "files")!;
  assert.equal(v.state, "ok", "the answer is in the owner's database, so a restart keeps it");
  assert.equal(texts(v)[1], "2");
});

test("a rule files.new then refresh changes the panel with no wait for the interval", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.install();
  await s.tick(); // the source's first run records and emits nothing; the panel's first run
  assert.equal(texts(s.view())[1], "0");
  const lastRun = s.view().lastRunAt;
  s.drop("new.txt");
  // One minute is the source's interval and the panel's is an hour: only the rule can have moved the panel.
  await s.tick(61_000);
  assert.notEqual(s.view().lastRunAt, lastRun);
  assert.equal(texts(s.view())[1], "1");
  const entry = s.engine.db.listEvents({ kind: "files.new" })[0]!;
  assert.deepEqual(entry.actions.map((a) => [a.rule, a.action, a.state]), [["new.refresh", "refresh files", "done"]]);
});

test("a machine that is not the owner runs nothing and says where the panel runs", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  s.engine.extensions.setOwner("files", { id: "m2", name: "box" }, new Date().toISOString());
  const v = s.view();
  assert.equal(v.state, "elsewhere");
  assert.equal(v.reason, "runs on box");
  assert.equal(v.runsHere, false);
  assert.deepEqual(v.rows, [], "the answer is the owner's, not this machine's");
  assert.deepEqual(await s.tick(3_600_000), [], "nothing runs here");
  const r = await (s.engine as unknown as { panels: { refresh(e: string, i: string): Promise<{ state: string; detail: string }> } }).panels.refresh("files", "files");
  assert.equal(r.state, "skipped");
  assert.match(r.detail, /runs on box, and this machine does not run it/);
});

test("a panel reads the journal of this machine when its manifest asks", async (t) => {
  const s = setup({ panels: [{ id: "files", place: "summary", run: ["sh", "-c", `cat | tr -d '\\n' | sed 's/.*"kind":"\\(files.new\\)".*/{"rows":[{"kind":"text","text":"saw \\1"}]}/; t; s/.*/{"rows":[{"kind":"text","text":"saw nothing"}]}/'`], every: "1m", events: { kinds: ["files.new"], limit: 5 } }] });
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  assert.deepEqual(texts(s.view()), ["saw nothing"]);
  s.drop("a.txt");
  await s.tick();
  await s.tick();
  assert.deepEqual(texts(s.view()), ["saw files.new"]);
});

test("a changed file suspends the panel; it keeps its last answer and says why", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  writeFileSync(join(s.dir, "extensions", "files", "panel.sh"), PANEL_SH + "\n# edited\n");
  assert.equal(s.view().state, "stopped");
  assert.match(s.view().reason!, /panel\.sh changed since a person approved it/);
  assert.equal(s.view().rows.length, 3);
  assert.equal(readFileSync(join(s.dir, "extensions", "files", "panel.sh"), "utf8").endsWith("# edited\n"), true);
});

test("a rule may refresh only a panel its own extension holds; save refuses it by name", (t) => {
  const s = setup({ rules: [{ id: "bad", on: "files.new", do: [{ refresh: "nope" }] }] });
  t.after(s.cleanup);
  assert.throws(() => s.save(), /the rule bad refreshes the panel nope, and this extension has the panels files/);
});

test("files approved inside the interval run at once: an answer of other code is not this panel's", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.install();
  s.drop("a.txt");
  await s.tick();
  assert.equal(s.view().state, "ok");
  const first = texts(s.view());
  // The interval is an hour. The reader edits the script and approves the new hash a minute later.
  writeFileSync(join(s.dir, "extensions", "files", "panel.sh"), PANEL_SH.replace("has files", "some files"));
  const saved = s.save();
  assert.equal(s.view().state, "stopped", "unapproved files run nothing");
  await s.engine.extensionApprove({ name: "files", hash: saved.hash!, rev: saved.rev }, "");
  assert.equal(s.view().state, "waiting", "the old answer is not shown as ok under new code");
  assert.equal(s.view().rows.length, 3, "and its rows stay under the word waiting");
  await s.tick(61_000);
  assert.equal(s.view().state, "ok");
  assert.equal(texts(s.view())[2], "some files");
  assert.notDeepEqual(texts(s.view()), first);
});

test("a panel that hangs does not hold back the others", async (t) => {
  const s = setup({ panels: [
    { id: "slow", place: "sidebar", run: ["sh", "-c", "sleep 5"], every: "1m", timeout: "1s" },
    { id: "files", place: "sidebar", run: ["sh", "-c", `echo '{"rows":[{"kind":"text","text":"fast"}]}'`], every: "1m" },
  ] });
  t.after(s.cleanup);
  await s.install();
  const started = Date.now();
  await s.tick();
  assert.ok(Date.now() - started < 4000);
  assert.deepEqual(texts(s.view()), ["fast"]);
  assert.match(s.engine.panelViews().find((p) => p.id === "slow")!.reason!, /did not finish in 1 seconds/);
});

test("a failure reason reaches the clients as one line of plain text", async (t) => {
  // The TUI paints the reason as it is: an OSC 52 escape here wrote the reader's clipboard.
  const s = setup({ panels: [{ id: "files", place: "sidebar", run: ["sh", "-c", `printf '\\033]52;c;aGk=\\007locked\\n' >&2; exit 1`], every: "1m" }] });
  t.after(s.cleanup);
  await s.install();
  await s.tick();
  assert.equal(s.view().state, "failed");
  assert.equal(s.view().reason, "]52;c;aGk= locked");
});
