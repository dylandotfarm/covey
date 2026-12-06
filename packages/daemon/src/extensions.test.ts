/**
 * Extensions, step 1a (#248): the hash, the scope record, the approval, the
 * revision and the skills a session receives.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Options, Query } from "@anthropic-ai/claude-agent-sdk";
import type { ExtensionInfo, MachineInfo, Project, Thread } from "@covey/protocol";
import { projectPool } from "@covey/client";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";
import { changedFiles, hashFiles, readExtensionFiles, scopeReaches } from "./extensions.js";

const NOW = "2026-01-01T00:00:00Z";
const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null, fleet: "Work" },
};
const QUERY = {
  async *[Symbol.asyncIterator]() {},
  supportedCommands: async () => [],
  interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
  backgroundTasks: async () => true,
} as unknown as Query;
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };

const project = (id: string, identity: string): Project => ({
  id, title: id, workspaceRoot: "/tmp", repositoryIdentity: identity, defaultModel: null, createdAt: NOW, updatedAt: NOW,
} as Project);
const thread = (id: string, projectId: string): Thread => ({
  id, projectId, title: id, provider: "claude", sessionId: `sess-${id}`, model: null,
  permissionMode: "default", branch: null, worktreePath: null, status: "idle", lastError: null,
  pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null,
  pinnedAt: null, movedTo: null, createdAt: NOW, updatedAt: NOW,
} as Thread);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-ext-"));
  const db = new Db(dir);
  db.putProject(project("pa", "org/a"));
  db.putProject(project("pb", "org/b"));
  db.putThread(thread("ta", "pa"));
  db.putThread(thread("tb", "pb"));
  const seen: Options[] = [];
  const engine = new Engine(db, MACHINE, {
    spawn: ({ options }) => { seen.push(options); return QUERY; },
    extensionsDir: join(dir, "extensions"),
  });
  /** Write the files of an extension, a skill included. */
  const write = (name: string, files: Record<string, string> = {}) => {
    const all = { "covey-extension.json": JSON.stringify({ name }), [`skills/${name}-how/SKILL.md`]: `---\nname: ${name}-how\ndescription: how\n---\nbody`, ...files };
    for (const [f, text] of Object.entries(all)) {
      mkdirSync(join(dir, "extensions", name, f, ".."), { recursive: true });
      writeFileSync(join(dir, "extensions", name, f), text);
    }
  };
  const turn = async (threadId: string) => {
    await engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId, turnId: randomUUID(), text: "hi" });
    await settle();
    return seen[seen.length - 1]!;
  };
  return { dir, db, engine, write, turn, seen, cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); } };
}

const pluginPaths = (o: Options) => (o.plugins ?? []).map((p) => p.path).filter((p) => p.includes(".plugins"));


/** The reader's own message opens the chat's turn (#331), as when they answer "is that ok?". */
function readerSaid(db: Db, threadId: string, text = "yes, go ahead"): void {
  const t = db.getThread(threadId)!;
  const turnId = randomUUID();
  const now = new Date().toISOString();
  db.putThread({ ...t, latestTurn: { turnId, state: "running", startedAt: now, completedAt: null } });
  db.putItem({ id: `u:${turnId}`, threadId, turnId, seq: db.nextThreadSeq(threadId), createdAt: now, updatedAt: now, kind: "user", text, attachments: [] });
}

test("the hash covers every file and its path, and names the file that changed", () => {
  const a = hashFiles(new Map([["a", Buffer.from("1")], ["b/c", Buffer.from("2")]]));
  const b = hashFiles(new Map([["b/c", Buffer.from("2")], ["a", Buffer.from("1")]]));
  assert.equal(a.hash, b.hash, "the order of reading is not part of it");
  assert.notEqual(a.hash, hashFiles(new Map([["a", Buffer.from("1")], ["b/d", Buffer.from("2")]])).hash, "a renamed file is a change");
  assert.deepEqual(changedFiles(a.perFile, hashFiles(new Map([["a", Buffer.from("1")], ["z", Buffer.from("9")]])).perFile), ["b/c", "z"]);
});

test("a link in the directory is refused, not followed", (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("linky");
  symlinkSync("/etc/passwd", join(s.dir, "extensions", "linky", "skills", "evil"));
  const r = readExtensionFiles(join(s.dir, "extensions", "linky"));
  assert.ok("error" in r && /skills\/evil is not a plain file/.test(r.error));
});

test("save is a compare-and-set on the rev, and a save that changes nothing is not an edit", (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const scope = { kind: "covey" } as const;
  const first = s.engine.extensionSave({ name: "tickets", scope, rev: null });
  assert.equal(first.rev, 1);
  assert.equal(s.engine.extensionSave({ name: "tickets", scope, rev: 1 }).rev, 1, "no change, no new rev");
  s.write("tickets", { "notes.md": "more" });
  assert.equal(s.engine.extensionSave({ name: "tickets", scope, rev: 1 }).rev, 2);
  // Two writers read rev 2; the second to write is told, by name.
  s.write("tickets", { "notes.md": "again" });
  assert.equal(s.engine.extensionSave({ name: "tickets", scope, rev: 2 }).rev, 3);
  assert.throws(() => s.engine.extensionSave({ name: "tickets", scope: { kind: "fleet", fleet: "work" }, rev: 2 }),
    (e: EngineError) => e.code === "conflict" && /at rev 3 on this machine, and the write came from rev 2/.test(e.message));
  assert.throws(() => s.engine.extensionSave({ name: "tickets", scope, rev: null }), (e: EngineError) => e.code === "conflict");
  s.write("nope");
  assert.throws(() => s.engine.extensionSave({ name: "nope", scope, rev: 4 }), (e: EngineError) => e.code === "conflict");
});

test("a name that is not safe, or is covey's own, is refused", (t) => {
  const s = setup();
  t.after(s.cleanup);
  for (const name of ["../x", "Up", "covey", ""]) {
    assert.throws(() => s.engine.extensionSave({ name, scope: { kind: "covey" }, rev: null }), (e: EngineError) => e.code === "bad_request", name);
  }
});

test("the manifest must name the directory it is in", (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets", { "covey-extension.json": JSON.stringify({ name: "other" }) });
  assert.throws(() => s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null }), /names "other" and the directory is "tickets"/);
});

test("approval hashes the daemon's own files and the rev, and records nothing on a difference", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  assert.equal(saved.state, "unapproved");
  await assert.rejects(s.engine.extensionApprove({ name: "tickets", hash: "0".repeat(64), rev: 1 }, ""), (e: EngineError) => e.code === "conflict" && /not to the/.test(e.message));
  await assert.rejects(s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 7 }, ""), (e: EngineError) => e.code === "conflict");
  assert.equal(s.engine.extensions.get("tickets").state, "unapproved");
  const done = await s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  assert.equal(done.state, "approved");
  assert.equal(done.approvedHash, saved.hash);
});

test("a changed file suspends the extension and the reason names the file; a scope change does as well", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  await s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  writeFileSync(join(s.dir, "extensions", "tickets", "skills", "tickets-how", "SKILL.md"), "changed");
  const hit = s.engine.extensions.get("tickets");
  assert.equal(hit.state, "suspended");
  assert.match(hit.reason!, /skills\/tickets-how\/SKILL\.md changed since a person approved it/);
  // Put it back and it is the approved extension again: the approval is the hash.
  s.write("tickets");
  assert.equal(s.engine.extensions.get("tickets").state, "approved");
  // A wider scope is a new question even with the same files.
  const wider = s.engine.extensionSave({ name: "tickets", scope: { kind: "fleet", fleet: "Work" }, rev: 1 });
  assert.equal(wider.rev, 2);
  assert.equal(wider.state, "suspended");
  assert.match(wider.reason!, /its scope changed to the fleet work/);
});

test("a session receives the skills of an approved extension in its scope and of none outside it", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const approve = async (name: string, scope: Parameters<typeof s.engine.extensionSave>[0]["scope"]) => {
    s.write(name);
    const saved = s.engine.extensionSave({ name, scope, rev: null });
    await s.engine.extensionApprove({ name, hash: saved.hash!, rev: 1 }, "");
  };
  await approve("everywhere", { kind: "covey" });
  await approve("workfleet", { kind: "fleet", fleet: "WORK" });
  await approve("homefleet", { kind: "fleet", fleet: "home" });
  await approve("onlya", { kind: "project", pool: projectPool(project("pa", "org/a"))! });
  s.write("draft");
  s.engine.extensionSave({ name: "draft", scope: { kind: "covey" }, rev: null });

  const a = pluginPaths(await s.turn("ta")).map((p) => p.split("/").pop()!.replace(/-[0-9a-f]{16}$/, "")).sort();
  assert.deepEqual(a, ["everywhere", "onlya", "workfleet"], "the other fleet's, and the unapproved one, are not handed over");
  const b = pluginPaths(await s.turn("tb")).map((p) => p.split("/").pop()!.replace(/-[0-9a-f]{16}$/, "")).sort();
  assert.deepEqual(b, ["everywhere", "workfleet"], "another project's extension does not reach this project");

  const dir = pluginPaths(s.seen[0]!)[0]!;
  assert.equal(JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8")).name, "ext-everywhere");
  assert.equal(existsSync(join(dir, "covey-extension.json")), false, "only the skills are copied");
  assert.equal(readFileSync(join(dir, "skills", "everywhere-how", "SKILL.md"), "utf8").includes("body"), true);
});

test("a suspended extension gives a session nothing, and the thread's note names the file, once", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  await s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  writeFileSync(join(s.dir, "extensions", "tickets", "covey-extension.json"), JSON.stringify({ name: "tickets", secrets: ["X"] }));
  assert.deepEqual(pluginPaths(await s.turn("ta")), []);
  const notes = (id: string) => s.engine.threadSnapshot(id).items.filter((i) => i.kind === "note" && /suspended/.test((i as { text: string }).text)) as { text: string }[];
  assert.equal(notes("ta").length, 1);
  assert.match(notes("ta")[0]!.text, /covey-extension\.json changed since a person approved it/);
  // The next session on the same change has nothing new to say.
  const again = s.engine.extensions.useExtensions(s.db.getProject("pa"), "work", "ta");
  assert.deepEqual(again.suspended.map((x) => x.once), [false]);
  // Another thread has not been told yet, and is.
  assert.deepEqual(s.engine.extensions.useExtensions(s.db.getProject("pa"), "work", "other").suspended.map((x) => x.once), [true]);
});

test("scopeReaches: the fleet is compared by key, a project by its pool", () => {
  assert.equal(scopeReaches({ kind: "fleet", fleet: "work" }, { fleet: "Work", pool: null }), true);
  assert.equal(scopeReaches({ kind: "fleet", fleet: "work" }, { fleet: "home", pool: null }), false);
  assert.equal(scopeReaches({ kind: "project", pool: "org/a" }, { fleet: "work", pool: null }), false);
});

test("a connection that names a thread cannot change an extension unless it is the chat", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const { startServer } = await import("./server.js");
  const { Updater } = await import("./update.js");
  const { ClaudeUpdater } = await import("./claudeUpdate.js");
  const { AppBuilder } = await import("./appBuild.js");
  const { default: WebSocket } = await import("ws");
  const port = await new Promise<number>((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => { const n = (srv.address() as AddressInfo).port; srv.close(() => res(n)); });
  });
  const server = await startServer({
    config: { machineId: "m1", name: "test", token: "t", port, bind: "loopback", createdAt: NOW } as never,
    engine: s.engine, updater: new Updater("m1", () => {}), builder: new AppBuilder("m1", () => {}), claude: new ClaudeUpdater("m1", () => {}), host: "127.0.0.1", log: () => {},
  });
  t.after(() => server.close());
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  t.after(() => ws.close());
  let id = 0;
  const rpc = (method: string, params: unknown) => new Promise<unknown>((res, rej) => {
    const n = ++id;
    const on = (d: Buffer) => { const m = JSON.parse(d.toString()); if (m.id !== n) return; ws.off("message", on); m.ok ? res(m.result) : rej(Object.assign(new Error(m.error?.message), { code: m.error?.code })); };
    ws.on("message", on);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await rpc("hello", { protocolVersion: 1, client: "agent", threadId: "ta" });
  const listed = (await rpc("extension.list", {})) as { extensions: ExtensionInfo[] };
  assert.deepEqual(listed.extensions, [], "reading is open");
  await assert.rejects(rpc("extension.save", { name: "tickets", scope: { kind: "covey" }, rev: null }), (e: { code?: string }) => e.code === "forbidden");
  await assert.rejects(rpc("extension.approve", { name: "tickets", hash: "x", rev: 1 }), (e: { code?: string }) => e.code === "forbidden");
  // Writing files a daemon may run is as much a change as a save, so a thread's agent cannot put them.
  await assert.rejects(rpc("extension.put", { bundle: { name: "tickets", scope: { kind: "covey" }, rev: 1, hash: "x", files: {} }, rev: null }), (e: { code?: string }) => e.code === "forbidden");
  assert.deepEqual(s.db.listExtensions(), []);
});

test("the chat's approval waits on the reader, and a no records nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  const chat = await s.engine.openChat();
  readerSaid(s.db, chat.threadId);
  const pending = async () => {
    for (let i = 0; i < 50; i++) {
      const a = s.engine.threadSnapshot(chat.threadId).items.find((x) => x.kind === "approval" && x.status === "pending");
      if (a) return a as { requestId: string; summary: string };
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("no approval appeared");
  };
  const no = s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, chat.threadId);
  const ask = await pending();
  // One plain line; the full effect folds under it (#331).
  assert.equal(ask.summary, "Approve the extension tickets for all of covey on this machine");
  assert.match((ask as { details?: string }).details ?? "", /it hands this skill to every session in that scope: tickets-how/);
  await s.engine.dispatch({ commandId: randomUUID(), type: "approval.respond", threadId: chat.threadId, requestId: ask.requestId, behavior: "deny" });
  await assert.rejects(no, (e: EngineError) => e.code === "denied");
  assert.equal(s.engine.extensions.get("tickets").state, "unapproved");
  const yes = s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, chat.threadId);
  const ask2 = await pending();
  await s.engine.dispatch({ commandId: randomUUID(), type: "approval.respond", threadId: chat.threadId, requestId: ask2.requestId, behavior: "allow" });
  assert.equal((await yes).state, "approved");
});

test("a built plugin that was edited or given a file is built again from the hashed bytes", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  await s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  const dir = pluginPaths(await s.turn("ta"))[0]!;
  const skill = join(dir, "skills", "tickets-how", "SKILL.md");
  writeFileSync(skill, "planted");
  writeFileSync(join(dir, "skills", "tickets-how", "extra.md"), "planted");
  const again = s.engine.extensions.useExtensions(s.db.getProject("pa"), "work", "ta");
  assert.deepEqual(again.plugins, [dir]);
  assert.equal(readFileSync(skill, "utf8").includes("body"), true, "the edit is gone");
  assert.equal(existsSync(join(dir, "skills", "tickets-how", "extra.md")), false, "the extra file is gone");
});

// ---- step 1b: the fleet route and the machine secrets -----------------------

const secrets = (e: Engine, w: { key: string; value: string | null }[]) =>
  e.dispatch({ commandId: randomUUID(), type: "machine.setSecrets", secrets: w });

test("put writes the files, scope and rev of another machine, and approves nothing", async (t) => {
  const a = setup(); const b = setup();
  t.after(a.cleanup); t.after(b.cleanup);
  a.write("tickets");
  const saved = a.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  await a.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  const bundle = a.engine.extensionExport("tickets");
  const put = b.engine.extensionPut({ bundle, rev: null });
  assert.equal(put.hash, saved.hash);
  assert.equal(put.rev, 1);
  assert.equal(put.state, "unapproved");
  // The receiving daemon hashes its own files and records the approval only when they are equal.
  await assert.rejects(b.engine.extensionApprove({ name: "tickets", hash: "0".repeat(64), rev: 1 }, ""), (e: EngineError) => e.code === "conflict");
  assert.equal(b.engine.extensions.get("tickets").state, "unapproved");
  assert.equal((await b.engine.extensionApprove({ name: "tickets", hash: bundle.hash, rev: 1 }, "")).state, "approved");
});

test("a machine whose files differ refuses the approval, and the other machine's approval does not reach it", async (t) => {
  const a = setup(); const b = setup();
  t.after(a.cleanup); t.after(b.cleanup);
  a.write("tickets"); b.write("tickets", { "skills/tickets-how/SKILL.md": "other" });
  const ha = a.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null }).hash!;
  b.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  await assert.rejects(b.engine.extensionApprove({ name: "tickets", hash: ha, rev: 1 }, ""), (e: EngineError) => e.code === "conflict" && /not to the/.test(e.message));
  assert.equal(b.engine.extensions.get("tickets").approvedHash, null);
});

test("put is a compare-and-set, refuses to lower a rev, and keeps an approval only for the same hash", async (t) => {
  const a = setup(); const b = setup();
  t.after(a.cleanup); t.after(b.cleanup);
  a.write("tickets");
  a.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  const one = a.engine.extensionExport("tickets");
  b.engine.extensionPut({ bundle: one, rev: null });
  await b.engine.extensionApprove({ name: "tickets", hash: one.hash, rev: 1 }, "");
  a.write("tickets", { "skills/tickets-how/SKILL.md": "second" });
  a.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: 1 });
  const two = a.engine.extensionExport("tickets");
  assert.equal(two.rev, 2);
  await assert.rejects(async () => b.engine.extensionPut({ bundle: two, rev: 9 }), (e: EngineError) => e.code === "conflict" && /rev 1/.test(e.message));
  const put = b.engine.extensionPut({ bundle: two, rev: 1 });
  // The approval names the old hash, so the new files are suspended and not run.
  assert.equal(put.rev, 2);
  assert.equal(put.state, "suspended");
  await assert.rejects(async () => b.engine.extensionPut({ bundle: one, rev: 2 }), (e: EngineError) => /newer than the rev 1/.test(e.message));
  // Putting the approved files back makes the old approval good again.
  const back = b.engine.extensionPut({ bundle: { ...one, rev: 3 }, rev: 2 });
  assert.equal(back.state, "approved");
});

test("a bundle is refused for a path outside the directory and for a hash that is not its files", (t) => {
  const a = setup(); const b = setup();
  t.after(a.cleanup); t.after(b.cleanup);
  a.write("tickets");
  a.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  const bundle = a.engine.extensionExport("tickets");
  for (const path of ["../evil", "/etc/passwd", "a//b", "a/../../b", "skills\\x"]) {
    const files = { ...bundle.files, [path]: Buffer.from("x").toString("base64") };
    const h = hashFiles(new Map(Object.entries(files).map(([p, v]) => [p, Buffer.from(v, "base64")]))).hash;
    assert.throws(() => b.engine.extensionPut({ bundle: { ...bundle, files, hash: h }, rev: null }), (e: EngineError) => e.code === "bad_request", path);
  }
  assert.throws(() => b.engine.extensionPut({ bundle: { ...bundle, hash: "0".repeat(64) }, rev: null }), (e: EngineError) => /nothing was written/.test(e.message));
  assert.equal(existsSync(join(b.dir, "extensions", "tickets")), false);
  assert.equal(b.engine.extensions.list().length, 0);
});

test("a machine secret goes to a command that names it and to nothing else", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets", { "covey-extension.json": JSON.stringify({ name: "tickets", secrets: ["JIRA_TOKEN"] }) });
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  await s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  // No value: it does not run with an empty one, and the reason names the secret and the machine.
  const missing = s.engine.extensions.get("tickets");
  assert.equal(missing.state, "suspended");
  assert.match(missing.reason!, /JIRA_TOKEN is not set on test/);
  assert.throws(() => s.engine.extensions.commandEnv("tickets"), (e: EngineError) => e.code === "not_approved");
  await secrets(s.engine, [{ key: "JIRA_TOKEN", value: "tok-123456" }, { key: "OTHER", value: "unnamed-value" }]);
  assert.equal(s.engine.extensions.get("tickets").state, "approved");
  assert.deepEqual(s.engine.extensions.commandEnv("tickets"), { JIRA_TOKEN: "tok-123456" });
  assert.deepEqual(s.engine.secretsList({ machine: true }).map((x) => x.key), ["JIRA_TOKEN", "OTHER"]);
  // Never in a session's environment, and never in the list a thread reads.
  assert.deepEqual(s.engine.secretsEnv("ta"), {});
  const opts = await s.turn("ta");
  assert.ok(!JSON.stringify(opts.env ?? {}).includes("tok-123456"));
  assert.ok(!JSON.stringify(s.engine.secretsList({ threadId: "ta" })).includes("JIRA"));
  // The summary a client reads moves with it.
  assert.equal(s.engine.machine.extensions?.find((e) => e.name === "tickets")?.state, "approved");
  await secrets(s.engine, [{ key: "JIRA_TOKEN", value: null }]);
  assert.equal(s.engine.machine.extensions?.find((e) => e.name === "tickets")?.state, "suspended");
});

test("a disabled extension runs nothing, keeps its approval, and comes back at the same hash", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  assert.throws(() => s.engine.extensionDisable({ name: "tickets" }), /not approved, so it runs nothing/);
  await s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  assert.equal(pluginPaths(await s.turn("ta")).length, 1);

  const off = s.engine.extensionDisable({ name: "tickets" });
  assert.equal(off.state, "disabled");
  assert.match(off.reason!, /switched off on test; covey admin extension enable tickets/);
  assert.equal(off.approvedHash, saved.hash, "the approval is kept");
  assert.equal(off.rev, 1, "a switch is not an edit");
  assert.throws(() => s.engine.extensionDisable({ name: "tickets" }), /already disabled/);
  // The first turn left a live session, so ask what a session would be handed now.
  const now = () => s.engine.extensions.useExtensions(s.db.getProject("pa"), "work", "ta");
  assert.deepEqual(now(), { plugins: [], suspended: [] }, "no skill reaches a session, and nothing is announced");
  assert.throws(() => s.engine.extensions.commandEnv("tickets"), /disabled/);

  const on = await s.engine.extensionEnable({ name: "tickets" }, "");
  assert.equal(on.state, "approved");
  assert.equal(now().plugins.length, 1);
  await assert.rejects(s.engine.extensionEnable({ name: "tickets" }, ""), /already enabled/);
});

test("a disabled extension that changed on disk comes back suspended, and a save keeps the switch", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  await s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  s.engine.extensionDisable({ name: "tickets" });
  writeFileSync(join(s.dir, "extensions", "tickets", "covey-extension.json"), JSON.stringify({ name: "tickets", secrets: ["X"] }));
  assert.equal(s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: 1 }).state, "disabled");
  const on = await s.engine.extensionEnable({ name: "tickets" }, "");
  assert.equal(on.state, "suspended", "enabling never approves files nobody read");
});

test("the chat asks the reader before it enables, and disabling asks nobody", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.write("tickets");
  const saved = s.engine.extensionSave({ name: "tickets", scope: { kind: "covey" }, rev: null });
  await s.engine.extensionApprove({ name: "tickets", hash: saved.hash!, rev: 1 }, "");
  s.engine.extensionDisable({ name: "tickets" });
  const chat = await s.engine.openChat();
  readerSaid(s.db, chat.threadId);
  const yes = s.engine.extensionEnable({ name: "tickets" }, chat.threadId);
  let ask: { requestId: string; summary: string } | undefined;
  for (let i = 0; i < 50 && !ask; i++) {
    ask = s.engine.threadSnapshot(chat.threadId).items.find((x) => x.kind === "approval" && x.status === "pending") as typeof ask;
    if (!ask) await new Promise((r) => setTimeout(r, 5));
  }
  assert.match(ask!.summary, /Switch the extension tickets on again for all of covey/);
  assert.equal(s.engine.extensions.get("tickets").state, "disabled", "nothing runs while the reader has not answered");
  await s.engine.dispatch({ commandId: randomUUID(), type: "approval.respond", threadId: chat.threadId, requestId: ask!.requestId, behavior: "allow" });
  assert.equal((await yes).state, "approved");
});
