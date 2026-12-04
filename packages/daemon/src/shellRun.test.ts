/**
 * A command the reader runs from the composer with `!`.
 *
 * The runner tests start a real pty through `pty/covey-pty.py`, because the
 * claims here are about what a terminal does: that a password typed at a
 * prompt with echo off never reaches the output, that a program which draws
 * its own screen is kept out of the transcript, and that ctrl+c reaches the
 * program as a signal. A fake would answer whatever the test expected.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { MachineInfo, Project, ShellRunItem, Thread, TerminalEvent } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";
import { autoReply, fakeCli, settle } from "./claudeFake.js";
import { SHELL_PREFIX, ShellRun, capOutput, findPython, shellTurnText } from "./shellRun.js";

const HAS_PYTHON = findPython() !== null;

/** Wait until `fn` is true, or give up. */
async function until(fn: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function item(command: string, cwd: string): ShellRunItem {
  return {
    id: "sh:1", threadId: "t1", turnId: null, seq: 0, createdAt: "", updatedAt: "",
    kind: "shell", command, cwd, status: "running", exitCode: null, signal: null, terminalId: "term1",
    panel: false, drew: false, output: null,
  };
}

/** Run one command to its end, typing `keys` at the times given. */
function run(command: string, keys: [number, string][] = [], o: { python?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "covey-shell-"));
  const states: ShellRunItem[] = [];
  const events: TerminalEvent[] = [];
  return new Promise<{ item: ShellRunItem; states: ShellRunItem[]; events: TerminalEvent[] }>((resolve) => {
    const r = new ShellRun(item(command, dir), { cols: 80, rows: 24, python: o.python }, {
      persist: (i) => states.push(i),
      emit: (_id, _t, ev) => events.push(ev),
      ended: (i) => { rmSync(dir, { recursive: true, force: true }); resolve({ item: i, states, events }); },
    });
    for (const [ms, data] of keys) setTimeout(() => r.proc.write(data), ms);
  });
}

// ---- the pure rules ---------------------------------------------------------

test("output over the cap loses its head, at a line, and says how many lines went", () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const { output, cutLines } = capOutput(text, 100);
  assert.ok(output.length <= 100);
  assert.ok(cutLines > 0);
  // The tail is what a reader ran the command to see.
  assert.match(output, /line 99$/);
  assert.equal(output.split("\n")[0], `line ${cutLines}`);
  assert.deepEqual(capOutput("short", 100), { output: "short", cutLines: 0 });
});

test("the agent is told the command, the output and the exit, and never what was typed", () => {
  const text = shellTurnText({ command: "ls", cwd: "/w", exitCode: 0, signal: null, drew: false, output: "a\nb" });
  assert.ok(text.startsWith(SHELL_PREFIX));
  assert.match(text, /\$ ls/);
  assert.match(text, /a\nb/);
  assert.match(text, /exited with 0/);
});

test("a program that drew its own screen sends no output at all", () => {
  const text = shellTurnText({ command: "claude /login", cwd: "/w", exitCode: 0, signal: null, drew: true, output: null });
  assert.match(text, /full-screen program/);
  assert.match(text, /kept none/);
});

test("output that holds a fence cannot close the fence around it", () => {
  const text = shellTurnText({ command: "cat README.md", cwd: "/w", exitCode: 0, signal: null, drew: false, output: "```js\nx\n```" });
  assert.match(text, /^````$/m);
});

test("a command the reader closed says so", () => {
  const text = shellTurnText({ command: "sleep 9", cwd: "/w", exitCode: null, signal: "SIGHUP", drew: false, output: null });
  assert.match(text, /closed it before it finished/);
});

// ---- the pty ----------------------------------------------------------------

test("a command runs in a terminal and its output is kept as text", { skip: !HAS_PYTHON }, async () => {
  const r = await run("tty >/dev/null && echo is-a-tty; printf 'one\\ntwo\\n'");
  assert.equal(r.item.status, "done");
  assert.equal(r.item.exitCode, 0);
  assert.equal(r.item.output, "is-a-tty\none\ntwo");
  assert.equal(r.item.drew, false);
  assert.equal(r.item.terminalId, null);
  assert.ok(r.events.some((e) => e.kind === "exit"));
});

test("a progress line rewritten with \\r is kept as the line it ended as", { skip: !HAS_PYTHON }, async () => {
  const r = await run("printf '10%%\\r50%%\\r100%%\\n'");
  assert.equal(r.item.output, "100%");
});

test("a password typed with echo off opens the panel and never reaches the output", { skip: !HAS_PYTHON }, async () => {
  const r = await run("stty -echo; printf 'Password: '; read x; stty echo; echo; echo length=${#x}", [[600, "hunter2\r"]]);
  assert.ok(r.states.some((s) => s.panel), "the panel opened for the prompt");
  assert.equal(r.item.drew, false, "a password prompt is not a screen program");
  assert.match(r.item.output!, /length=7/);
  assert.doesNotMatch(r.item.output!, /hunter2/);
});

test("a prompt that waits with echo on opens the panel", { skip: !HAS_PYTHON }, async () => {
  const r = await run("printf 'continue? [y/N] '; read x; echo got=$x", [[1500, "y\r"]]);
  assert.ok(r.states.some((s) => s.panel && s.status === "running"));
  assert.match(r.item.output!, /got=y/);
});

test("a program that uses the alternate screen keeps no output", { skip: !HAS_PYTHON }, async () => {
  const r = await run("printf '\\033[?1049hSECRET\\033[?1049l'; echo after");
  assert.equal(r.item.drew, true);
  assert.equal(r.item.panel, true);
  assert.equal(r.item.output, null);
});

test("a program in raw mode keeps no output, because it can draw the keys", { skip: !HAS_PYTHON }, async () => {
  const r = await run("stty raw -echo; head -c 3 >/dev/null; stty sane; echo typed", [[600, "abc"]]);
  assert.equal(r.item.drew, true);
  assert.equal(r.item.output, null);
});

test("ctrl+c reaches the program as a signal", { skip: !HAS_PYTHON }, async () => {
  const r = await run("sleep 30", [[400, "\x03"]]);
  assert.equal(r.item.signal, "SIGINT");
});

test("with no Python the command still runs, through pipes", async () => {
  const r = await run("tty >/dev/null || echo no-tty; echo hi", [], { python: null });
  assert.equal(r.item.exitCode, 0);
  assert.equal(r.item.output, "no-tty\nhi");
});

// ---- through the engine -----------------------------------------------------

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-shellrun-"));
  const db = new Db(dir);
  db.putProject({
    id: "p1", title: "p", workspaceRoot: dir, repositoryIdentity: null,
    defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Project);
  db.putThread({
    id: "t1", projectId: "p1", title: "New thread", provider: "claude", sessionId: "sess-t1", model: null,
    permissionMode: "default", branch: null, worktreePath: null, status: "idle", lastError: null,
    pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
    pinnedAt: null, movedTo: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Thread);
  const cli = fakeCli();
  let engine = new Engine(db, { ...MACHINE }, { spawn: autoReply(cli) });
  const shells = () => engine.threadSnapshot("t1").items.filter((i): i is ShellRunItem => i.kind === "shell");
  const sentText = () => cli.sent.map((m) => {
    const c = m.message.content;
    return typeof c === "string" ? c : c.map((b) => ("text" in b ? b.text : "")).join("");
  });
  return {
    db, cli, shells, sentText,
    get engine() { return engine; },
    /** A second engine on the same database: what a daemon restart is. */
    restart() { engine.shutdown(); engine = new Engine(new Db(dir), { ...MACHINE }, { spawn: autoReply(cli) }); return engine; },
    cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("a ! command is an item, and its output goes to the agent as a turn", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const { itemId } = s.engine.shellRun({ threadId: "t1", command: "echo hello" });
  assert.equal(s.shells()[0]!.status, "running");
  await until(() => s.sentText().length === 1);
  await settle();
  const done = s.shells().find((i) => i.id === itemId)!;
  assert.equal(done.status, "done");
  assert.equal(done.output, "hello");
  // The item stands where the reader's message would; covey writes none.
  assert.equal(s.engine.threadSnapshot("t1").items.filter((i) => i.kind === "user").length, 0);
  assert.ok(done.turnId, "the item belongs to the turn it started");
  const text = s.sentText()[0]!;
  assert.ok(text.startsWith(SHELL_PREFIX));
  assert.match(text, /\$ echo hello/);
  // The thread is named after the command, not after covey's sentence.
  assert.equal(s.db.getThread("t1")!.title, "$ echo hello");
});

test("one ! command at a time per thread", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const { terminalId } = s.engine.shellRun({ threadId: "t1", command: "sleep 30" });
  assert.throws(() => s.engine.shellRun({ threadId: "t1", command: "ls" }), (e: EngineError) => e.code === "busy");
  s.engine.terminalClose(terminalId);
  await until(() => s.shells()[0]!.status === "done");
  assert.equal(s.shells()[0]!.signal, "SIGHUP");
});

test("a resize of a ! command is told to every client, and a size it has is not", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const seen: unknown[] = [];
  const off = s.engine.onTerminal((_id, ev) => { if (ev.kind === "resize") seen.push(ev); });
  t.after(off);
  const { terminalId } = s.engine.shellRun({ threadId: "t1", command: "sleep 30", cols: 40, rows: 20 });
  s.engine.terminalResize(terminalId, 40, 20);
  assert.deepEqual(seen, [], "the size it already has changes nothing");
  s.engine.terminalResize(terminalId, 100, 30);
  assert.deepEqual(seen, [{ kind: "resize", cols: 100, rows: 30 }]);
  assert.equal(s.engine.shellAttach(terminalId).cols, 100, "an attach reads the size the pty has");
  s.engine.terminalClose(terminalId);
  await until(() => s.shells()[0]!.status === "done");
});

test("an empty command is refused", (t) => {
  const s = setup();
  t.after(s.cleanup);
  assert.throws(() => s.engine.shellRun({ threadId: "t1", command: "   " }), (e: EngineError) => e.code === "bad_body");
});

test("a late client attaches and reads what the command wrote so far", { skip: !HAS_PYTHON }, async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const { terminalId } = s.engine.shellRun({ threadId: "t1", command: "echo early; sleep 30" });
  await until(() => /early/.test(s.engine.shellAttach(terminalId).scrollback));
  s.engine.terminalInput(terminalId, "\x03");
  await until(() => s.shells()[0]!.status === "done");
  assert.throws(() => s.engine.shellAttach(terminalId), (e: EngineError) => e.code === "not_found");
});

test("archiving the thread ends the command and tells the agent nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.engine.shellRun({ threadId: "t1", command: "sleep 30" });
  await s.engine.dispatch({ commandId: randomUUID(), type: "thread.archive", threadId: "t1", archived: true } as never);
  await until(() => s.shells()[0]!.status === "done");
  await settle();
  assert.equal(s.cli.sent.length, 0);
  // The command is gone from the daemon too, so the thread could run another.
  assert.throws(() => s.engine.shellAttach(s.shells()[0]!.id.slice(3)), (e: EngineError) => e.code === "not_found");
});

test("a daemon that stops under a ! command writes it as closed, and tells the agent nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.engine.shellRun({ threadId: "t1", command: "sleep 30" });
  const before = s.db.threadSeq("t1");
  s.restart();
  await settle();
  const item = s.shells()[0]!;
  assert.equal(item.status, "done");
  // What a client that reconnects is sent: the log, not the row.
  const told = s.db.threadEventsAfter("t1", before)!.find((e) => e.kind === "item.upserted" && e.item.id === item.id);
  assert.ok(told && told.kind === "item.upserted" && told.item.kind === "shell" && told.item.status === "done");
  assert.equal(item.signal, "SIGHUP");
  assert.equal(item.terminalId, null);
  assert.equal(s.cli.sent.length, 0);
});

test("a daemon that starts finds a ! command still recorded as running, and closes it", (t) => {
  const s = setup();
  t.after(s.cleanup);
  // What a daemon that died without its shutdown leaves behind.
  s.db.putItem({
    id: "sh:lost", threadId: "t1", turnId: null, seq: 1, createdAt: "", updatedAt: "",
    kind: "shell", command: "claude", cwd: "/", status: "running", exitCode: null, signal: null,
    terminalId: "gone", panel: true, drew: true, output: null,
  } as ShellRunItem);
  const before = s.db.threadSeq("t1");
  s.restart();
  const item = s.shells().find((i) => i.id === "sh:lost")!;
  const told = s.db.threadEventsAfter("t1", before)!.find((e) => e.kind === "item.upserted" && e.item.id === "sh:lost");
  assert.ok(told && told.kind === "item.upserted" && told.item.kind === "shell" && told.item.status === "done");
  assert.equal(item.status, "done");
  assert.equal(item.terminalId, null);
  assert.equal(item.signal, "SIGHUP");
});

test("a ! command that ends behind a running turn waits as a queued row a restart keeps", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.cli.held = true;
  await s.engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: "t1", turnId: randomUUID(), text: "work" } as never);
  await settle();
  // A turn that is running but not the live session's own cannot fold it in.
  const t1 = s.db.getThread("t1")!;
  s.db.putThread({ ...t1, latestTurn: { ...t1.latestTurn!, turnId: "other" } });
  s.engine.shellRun({ threadId: "t1", command: "echo queued" });
  await until(() => s.engine.threadSnapshot("t1").items.some((i) => i.kind === "user" && i.queued === true));
  const row = s.engine.threadSnapshot("t1").items.find((i) => i.kind === "user" && i.queued === true)!;
  assert.equal(row.kind === "user" && row.system, true);
  assert.match(row.kind === "user" ? row.text : "", /\$ echo queued/);
  assert.equal(s.db.getThread("t1")!.queuedTurns, 1);
  // The queue is rebuilt from the rows, so the turn outlives the daemon.
  s.restart();
  assert.equal(s.db.getThread("t1")!.queuedTurns, 1);
});
