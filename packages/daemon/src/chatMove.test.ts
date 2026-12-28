/**
 * Moving the covey chat between two machines (#270), against two real engines.
 *
 * The client's `moveChat` is the thing under test, with each connection
 * answered by an engine's own methods, so the proof covers what the daemons do
 * with the calls and not what a fake says. What must hold: the conversation and
 * the files arrive, the new session holds the *target's* admin key, the old
 * machine stops holding a chat, and a refusal changes nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { chatTarget, moveChat, planChatMove, type ChatCall, type ChatSide } from "@covey/client";
import { CHAT_MOVE_TOKEN_MS, isChatProject, type ApprovalItem, type CommandEnvelope, type MachineInfo, type ThreadExport } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";

const info = (id: string): MachineInfo => ({
  machineId: id, name: id, os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
});

function fakeQuery(prompt: AsyncIterable<SDKUserMessage>, options: Options, seen: Options[]): Query {
  seen.push(options);
  let stop: (() => void) | null = null;
  options.abortController?.signal.addEventListener("abort", () => stop?.());
  void (async () => { for await (const _ of prompt) { /* nothing to answer */ } })();
  return {
    async *[Symbol.asyncIterator]() { await new Promise<void>((r) => (stop = r)); },
    supportedCommands: async () => [], interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
    backgroundTasks: async () => true,
  } as unknown as Query;
}

function machine(id: string) {
  const dir = mkdtempSync(join(tmpdir(), `covey-move-${id}-`));
  const db = new Db(dir);
  const seen: Options[] = [];
  const engine = new Engine(db, { ...info(id), projectsDir: join(dir, "projects") }, {
    spawn: ({ prompt, options }) => fakeQuery(prompt, options, seen), plugins: ["/nowhere/plugin"],
  });
  const side = (): ChatSide => ({ name: id, machineId: id, fleet: null, projects: db.listProjects(), threads: db.listThreads() });
  /** The rpcs a move uses, answered by the engine itself. */
  const call: ChatCall = {
    async call(method, p) {
      const q = p as { threadId: string; dir: string; path: string; bytes: string; export: ThreadExport };
      switch (method) {
        case "thread.listDir": return engine.listThreadDir(q.threadId, q.dir);
        case "thread.readFile": return engine.readThreadFile(q.threadId, q.path);
        case "thread.export": return engine.exportThread(q.threadId);
        case "thread.import": return engine.importChat(q.export);
        case "chat.importScoped": return engine.importChat(q.export, (p as { projectId?: string }).projectId);
        case "chat.putFile": return engine.putChatFile(q.threadId, q.path, q.bytes);
        case "command": return engine.dispatch(p as CommandEnvelope);
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return { id, dir, db, engine, seen, side, call, cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); } };
}

/** A chat with a conversation, a file, and a dropped file in its own store. */
async function chatWithWork(m: ReturnType<typeof machine>) {
  const chat = await m.engine.openChat();
  const project = m.db.getProject(chat.projectId)!;
  mkdirSync(join(project.workspaceRoot, "notes"), { recursive: true });
  writeFileSync(join(project.workspaceRoot, "notes", "fleet.md"), "box is always on\n");
  const store = join(project.workspaceRoot, ".covey", "threads", chat.threadId, "files");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "shot.png"), Buffer.from([1, 2, 3, 4]));
  const now = new Date().toISOString();
  m.db.putItem({ id: "n1", threadId: chat.threadId, turnId: null, seq: m.db.nextThreadSeq(chat.threadId), createdAt: now, updatedAt: now, kind: "note", tone: "info", text: `see ${join(store, "shot.png")}` });
  return { ...chat, project, store };
}

test("the chat moves with its conversation and its files, and the old machine stops holding it", async (t) => {
  const [a, b] = [machine("dylan"), machine("box")];
  t.after(() => { a.cleanup(); b.cleanup(); });
  const chat = await chatWithWork(a);
  const plan = planChatMove(a.side(), b.side());
  assert.ok(!("error" in plan), JSON.stringify(plan));
  const moved = await moveChat(a.call, b.call, plan, { from: "dylan", to: "box" });
  assert.equal(moved.files, 2);

  // The target made its own chat project, and the conversation and files are in it.
  const there = b.db.listProjects().find(isChatProject)!;
  assert.ok(there, "box holds a chat project");
  assert.notEqual(there.id, chat.project.id);
  const thread = b.db.getThread(moved.threadId)!;
  assert.equal(thread.projectId, there.id);
  assert.equal(readFileSync(join(there.workspaceRoot, "notes", "fleet.md"), "utf8"), "box is always on\n");
  const newStore = join(there.workspaceRoot, ".covey", "threads", moved.threadId, "files");
  assert.deepEqual([...readFileSync(join(newStore, "shot.png"))], [1, 2, 3, 4]);
  // The conversation names the new store, never the old machine's directory.
  const text = JSON.stringify(b.db.allItems(moved.threadId));
  assert.ok(text.includes(newStore), "the dropped file's path was rewritten");
  assert.ok(!text.includes(chat.store), "no path of the old machine is left");

  // The old machine holds no chat project at all, so no client counts it.
  assert.equal(a.db.listProjects().find(isChatProject), undefined);
  assert.equal(a.db.getThread(chat.threadId), null);
  const target = chatTarget([
    { key: "dylan", connected: true, fleet: "covey", projects: a.db.listProjects() },
    { key: "box", connected: true, fleet: "covey", projects: b.db.listProjects() },
  ], "covey");
  assert.deepEqual(target, { kind: "open", key: "box" });
});

test("the moved chat's session holds the target's own admin key", async (t) => {
  const [a, b] = [machine("dylan"), machine("box")];
  t.after(() => { a.cleanup(); b.cleanup(); });
  await chatWithWork(a);
  const plan = planChatMove(a.side(), b.side());
  assert.ok(!("error" in plan));
  const moved = await moveChat(a.call, b.call, plan, { from: "dylan", to: "box" });
  await b.engine.dispatch({ type: "turn.send", threadId: moved.threadId, turnId: randomUUID(), text: "hello from box", commandId: randomUUID() });
  for (let i = 0; i < 20 && b.seen.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  const key = (b.seen[0]?.env as Record<string, string> | undefined)?.COVEY_ADMIN_KEY;
  assert.ok(key, "the new session has an admin key");
  assert.ok(b.engine.isAdminKey(key), "and it is box's own");
  assert.ok(!a.engine.isAdminKey(key), "which dylan does not accept");
});

test("a project chat moves to the machine that holds the same project, and to no other", async (t) => {
  const [a, b] = [machine("dylan"), machine("box")];
  t.after(() => { a.cleanup(); b.cleanup(); });
  const covey = await a.engine.openChat();
  await a.engine.dispatch({ type: "project.create", local: "notes", commandId: randomUUID() });
  const mine = a.db.listProjects().find((p) => p.localId === "notes")!;
  const chat = await a.engine.openScopedChat(mine.id);
  const none = planChatMove(a.side(), b.side(), chat.threadId);
  assert.ok("error" in none && /box does not hold the project notes, so its chat cannot live there/.test(none.error), JSON.stringify(none));

  await b.engine.dispatch({ type: "project.create", local: "notes", commandId: randomUUID() });
  const there = b.db.listProjects().find((p) => p.localId === "notes")!;
  // box holds a covey chat, which is another chat and no reason to refuse.
  await b.engine.openChat();
  const plan = planChatMove(a.side(), b.side(), chat.threadId);
  assert.ok(!("error" in plan), JSON.stringify(plan));
  assert.match(plan.summary, /^Move the project chat of notes from dylan to box/);
  const moved = await moveChat(a.call, b.call, plan, { from: "dylan", to: "box" });
  const landed = b.db.getProject(b.db.getThread(moved.threadId)!.projectId)!;
  assert.equal(landed.chatOf, there.id, "it is about the project box holds");
  assert.deepEqual(await b.engine.openScopedChat(there.id), { projectId: landed.id, threadId: moved.threadId });
  assert.equal(a.db.getProject(chat.projectId), null, "the first copy is gone");
  assert.ok(a.db.getThread(covey.threadId), "and the covey chat of dylan stays");

  const second = await a.engine.openScopedChat(mine.id);
  const held = planChatMove(a.side(), b.side(), second.threadId);
  assert.ok("error" in held && /box already holds a project chat for notes/.test(held.error), JSON.stringify(held));
});

test("a target that holds a chat is refused by name, and nothing changes", async (t) => {
  const [a, b] = [machine("dylan"), machine("box")];
  t.after(() => { a.cleanup(); b.cleanup(); });
  const chat = await chatWithWork(a);
  await b.engine.openChat();
  const plan = planChatMove(a.side(), b.side());
  assert.ok("error" in plan && /box already holds a covey chat/.test(plan.error), JSON.stringify(plan));
  // The daemon refuses too, whatever the client planned.
  const exp = await a.engine.exportThread(chat.threadId);
  await assert.rejects(() => b.engine.importChat(exp), /box already holds a covey chat/);
  assert.ok(a.db.getThread(chat.threadId), "the first copy is untouched");
});

test("an archived chat project still counts as holding the chat", async (t) => {
  const [a, b] = [machine("dylan"), machine("box")];
  t.after(() => { a.cleanup(); b.cleanup(); });
  await chatWithWork(a);
  const held = (await b.engine.openChat()).projectId;
  await b.engine.dispatch({ type: "project.archive", projectId: held, archived: true, commandId: randomUUID() });
  const plan = planChatMove(a.side(), b.side());
  assert.ok("error" in plan && /\(archived\)/.test(plan.error), JSON.stringify(plan));
});

test("a file too large refuses the move before anything is written", async (t) => {
  const [a, b] = [machine("dylan"), machine("box")];
  t.after(() => { a.cleanup(); b.cleanup(); });
  const chat = await chatWithWork(a);
  writeFileSync(join(chat.project.workspaceRoot, "huge.bin"), Buffer.alloc(9 * 1024 * 1024));
  const plan = planChatMove(a.side(), b.side());
  assert.ok(!("error" in plan));
  await assert.rejects(() => moveChat(a.call, b.call, plan, { from: "dylan", to: "box" }), /huge\.bin weighs/);
  assert.equal(b.db.listProjects().find(isChatProject), undefined, "box was never touched");
  assert.ok(existsSync(join(chat.project.workspaceRoot, "huge.bin")));
  assert.ok(a.db.getThread(chat.threadId));
});

test("chat.putFile writes into the chat only, and never outside its directory", async (t) => {
  const a = machine("dylan");
  t.after(a.cleanup);
  const chat = await chatWithWork(a);
  assert.throws(() => a.engine.putChatFile(chat.threadId, "../escape.txt", "eA=="), /outside the thread's directory/);
  a.db.putProject({ id: "p9", title: "Notes", workspaceRoot: a.dir, repositoryIdentity: null, kind: "local", localId: "notes", defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
  await a.engine.dispatch({ type: "thread.create", projectId: "p9", threadId: "t9", sessionId: "s9", commandId: randomUUID() });
  assert.throws(() => a.engine.putChatFile("t9", "x.txt", "eA=="), /covey chat's directory only/);
});

test("planChatMove refuses another fleet, the same machine and a missing chat by name", () => {
  const side = (name: string, fleet: string | null, withChat: boolean): ChatSide => ({
    name, machineId: name, fleet,
    projects: withChat ? [{ id: "c", title: "covey", kind: "local", localId: ".covey", workspaceRoot: "/c" } as never] : [],
    threads: withChat ? [{ id: "t", projectId: "c", title: "covey chat", createdAt: "2026-01-01", status: "idle", archivedAt: null, movedTo: null, latestTurn: null, pendingApprovals: 0, queuedTurns: 0 } as never] : [],
  });
  const other = planChatMove(side("dylan", null, true), side("lab", "work", false));
  assert.ok("error" in other && /fleet work/.test(other.error) && /Nothing was changed/.test(other.error));
  const same = planChatMove(side("dylan", null, true), { ...side("dylan", null, false) });
  assert.ok("error" in same && /already on dylan/.test(same.error));
  const none = planChatMove(side("dylan", null, false), side("box", null, false));
  assert.ok("error" in none && /holds no covey chat/.test(none.error));
});

/** The reader's own message opens the chat's turn (#331), as when they answer "is that ok?". */
function readerSaid(db: Db, threadId: string, text = "yes, go ahead"): void {
  const t = db.getThread(threadId)!;
  const turnId = randomUUID();
  const now = new Date().toISOString();
  db.putThread({ ...t, latestTurn: { turnId, state: "running", startedAt: now, completedAt: null } });
  db.putItem({ id: `u:${turnId}`, threadId, turnId, seq: db.nextThreadSeq(threadId), createdAt: now, updatedAt: now, kind: "user", text, attachments: [] });
}

/** A machine whose clock the test sets, with a chat the reader has said yes to moving. */
async function approved(t: { after(fn: () => void): void }, to = "m-box") {
  const dir = mkdtempSync(join(tmpdir(), "covey-token-"));
  let clock = Date.now();
  const db = new Db(dir);
  const engine = new Engine(db, { ...info("dylan"), projectsDir: join(dir, "projects") }, {
    spawn: ({ prompt, options }) => fakeQuery(prompt, options, []), plugins: ["/nowhere/plugin"], now: () => clock,
  });
  t.after(() => { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const chat = await engine.openChat();
  readerSaid(db, chat.threadId);
  // The reader's yes: the approval appears in the chat, and the test answers it.
  const asked = engine.adminAsk(chat.threadId, "Move the covey chat to box", { type: "project.delete", projectId: chat.projectId }, undefined, { to });
  let item;
  for (let i = 0; i < 50 && !item; i++) { item = engine.threadSnapshot(chat.threadId).items.find((x) => x.kind === "approval" && x.status === "pending"); await new Promise((r) => setTimeout(r, 5)); }
  await engine.dispatch({ type: "approval.respond", threadId: chat.threadId, requestId: (item as ApprovalItem).requestId, behavior: "allow", commandId: randomUUID() });
  const token = (await asked)!;
  return { engine, db, chat, token, advance: (ms: number) => { clock += ms; } };
}

test("the reader's yes makes a token, and the normal path uses it once to delete", async (t) => {
  const { engine, db, chat, token } = await approved(t);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.deepEqual(await engine.moveToken({ token, to: "m-box" }), { ok: true }, "a check deletes nothing");
  assert.ok(engine.threadSnapshot(chat.threadId));
  await engine.moveToken({ token, to: "m-box", delete: true });
  assert.equal(db.listProjects().find(isChatProject), undefined);
});

test("a move token is refused by name when it is missing, used, expired or for another target", async (t) => {
  const { engine, chat, token } = await approved(t);
  await assert.rejects(() => engine.moveToken({ token: "", to: "m-box", delete: true }), /needs the token the reader's yes made/);
  await assert.rejects(() => engine.moveToken({ token: "f".repeat(64), to: "m-box", delete: true }), /no such move token/);
  await assert.rejects(() => engine.moveToken({ token, to: "m-lab", delete: true }), /for another machine/);
  assert.ok(engine.threadSnapshot(chat.threadId), "a wrong target deletes nothing and does not use the token");
  await engine.moveToken({ token, to: "m-box", delete: true });
  await assert.rejects(() => engine.moveToken({ token, to: "m-box", delete: true }), /used already/);
  await assert.rejects(() => engine.moveToken({ token, to: "m-box" }), /used already/);
  const second = await approved(t);
  second.advance(CHAT_MOVE_TOKEN_MS + 1);
  await assert.rejects(() => second.engine.moveToken({ token: second.token, to: "m-box", delete: true }), /has expired/);
  assert.ok(second.engine.threadSnapshot(second.chat.threadId), "an expired token deletes nothing");
});
