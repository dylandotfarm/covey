/**
 * The covey chat (#247): a thread of a project the daemon makes itself, whose
 * session alone holds the admin tier.
 *
 * Three things are proven here. The chat is one thread, however many clients
 * ask for it at once. The admin key reaches the chat's session and no other.
 * And over a real socket on loopback: an ordinary thread is refused by name,
 * the chat is not, and a delete waits on the reader's approval.
 */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { WebSocket } from "ws";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { COVEY_CHAT_LOCAL_ID, chatLevel, isChatProject, type ApprovalItem, type Command, type MachineInfo, type Project, type Thread } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine, EngineError } from "./engine.js";
import { startServer } from "./server.js";
import { Updater } from "./update.js";
import { ClaudeUpdater } from "./claudeUpdate.js";
import { AppBuilder } from "./appBuild.js";
import { COVEY_CHAT_PREAMBLE, COVEY_LOCAL_PREAMBLE, preambleFor, sharedNote } from "./plugin.js";
import { CHAT_READ_COMMANDS, chatKey, describeDestructive } from "./chat.js";
import type { DaemonConfig } from "./config.js";

/** What an rpc that failed rejects with: the daemon's code and its sentence. */
type RpcError = Error & { code?: string };

const MACHINE: MachineInfo = {
  machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => res(port));
    });
  });
}

/** A stand-in CLI that records the options it started with and never answers. */
function fakeQuery(prompt: AsyncIterable<SDKUserMessage>, options: Options, seen: Options[]): Query {
  seen.push(options);
  let stop: (() => void) | null = null;
  options.abortController?.signal.addEventListener("abort", () => stop?.());
  void (async () => { for await (const _ of prompt) { /* nothing to answer */ } })();
  return {
    async *[Symbol.asyncIterator]() { await new Promise<void>((r) => (stop = r)); },
    supportedCommands: async () => [],
    interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
    backgroundTasks: async () => true,
  } as unknown as Query;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-chat-"));
  const db = new Db(dir);
  db.putProject({
    id: "p1", title: "Notes", workspaceRoot: dir, repositoryIdentity: null, kind: "local", localId: "notes",
    defaultModel: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  } as Project);
  const seen: Options[] = [];
  const engine = new Engine(db, { ...MACHINE, projectsDir: join(dir, "projects") }, {
    spawn: ({ prompt, options }) => fakeQuery(prompt, options, seen),
    plugins: ["/nowhere/plugin"],
  });
  const send = (cmd: Command) => engine.dispatch({ ...cmd, commandId: randomUUID() });
  const newThread = async (id: string) => { await send({ type: "thread.create", projectId: "p1", threadId: id, sessionId: `s-${id}` }); return id; };
  return {
    db, engine, dir, seen, send, newThread,
    async turn(threadId: string) { await send({ type: "turn.send", threadId, turnId: randomUUID(), text: "go" }); await settle(); },
    cleanup() { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** A real server on loopback, and one client of it. */
async function socket(engine: Engine, t: { after(fn: () => void): void }) {
  const port = await freePort();
  const server = await startServer({
    config: { machineId: "m1", name: "test", token: "t", port, bind: "loopback", createdAt: "2026-01-01T00:00:00Z" } as DaemonConfig,
    engine, updater: new Updater("m1", () => {}), builder: new AppBuilder("m1", () => {}), claude: new ClaudeUpdater("m1", () => {}), host: "127.0.0.1", log: () => {},
  });
  t.after(() => server.close());
  return async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
    t.after(() => ws.close());
    let id = 0;
    const rpc = (method: string, params: unknown) => new Promise<{ threadId?: string } | null>((res, rej) => {
      const reqId = ++id;
      const onMessage = (d: Buffer) => {
        const m = JSON.parse(d.toString());
        if (m.id !== reqId) return;
        ws.off("message", onMessage);
        m.ok ? res(m.result) : rej(Object.assign(new Error(m.error?.message ?? "rpc failed"), { code: m.error?.code }));
      };
      ws.on("message", onMessage);
      ws.send(JSON.stringify({ id: reqId, method, params }));
    });
    return { ws, rpc };
  };
}

/** The approval the daemon put in a thread, once it is there. */
async function pendingAsk(engine: Engine, threadId: string): Promise<ApprovalItem> {
  for (let i = 0; i < 50; i++) {
    const a = engine.threadSnapshot(threadId).items.find((x) => x.kind === "approval" && x.status === "pending");
    if (a) return a as ApprovalItem;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("no approval appeared");
}

test("chat.open makes the covey chat once: one project, one thread, whoever asks", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  // Two clients select the title row at the same moment.
  const [a, b] = await Promise.all([s.engine.openChat(), s.engine.openChat()]);
  assert.deepEqual(a, b, "two callers land in one conversation");
  const p = s.db.getProject(a.projectId)!;
  assert.equal(isChatProject(p), true);
  assert.equal(p.localId, COVEY_CHAT_LOCAL_ID);
  assert.equal(p.workspaceRoot, join(s.dir, "projects", "local", COVEY_CHAT_LOCAL_ID));
  assert.equal(existsSync(p.workspaceRoot), true);
  assert.equal(s.db.listThreads().filter((x) => x.projectId === p.id).length, 1);
  assert.deepEqual(await s.engine.openChat(), a, "a later call answers the same thread");

  // Archived, the chat is put away, and the next open starts a fresh one.
  await s.send({ type: "thread.archive", threadId: a.threadId, archived: true });
  const c = await s.engine.openChat();
  assert.equal(c.projectId, a.projectId);
  assert.notEqual(c.threadId, a.threadId);
});

test("the reader's own local project called covey is not the chat", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.send({ type: "project.create", local: ".covey" });
  const mine = s.db.listProjects().find((p) => p.title === ".covey")!;
  assert.equal(mine.localId, "covey", "a typed name never comes out as the chat's identity");
  assert.equal(isChatProject(mine), false);
  const chat = await s.engine.openChat();
  assert.notEqual(chat.projectId, mine.id);
});

test("the chat's session holds the admin key and its own note, and no other session does", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  process.env.COVEY_ADMIN_KEY = "inherited-from-whoever-started-this-daemon";
  t.after(() => { delete process.env.COVEY_ADMIN_KEY; });
  await s.newThread("t1");
  await s.turn("t1");
  const chat = await s.engine.openChat();
  await s.turn(chat.threadId);

  const [plain, admin] = s.seen;
  const plainEnv = plain!.env as Record<string, string>;
  const adminEnv = admin!.env as Record<string, string>;
  assert.equal(plainEnv.COVEY_ADMIN_KEY, undefined, "an inherited key is taken out of an ordinary session");
  assert.match(adminEnv.COVEY_ADMIN_KEY!, /^[0-9a-f]{64}$/);
  assert.equal(s.engine.isAdminKey(adminEnv.COVEY_ADMIN_KEY), true);
  assert.equal(s.engine.isAdminKey("inherited-from-whoever-started-this-daemon"), false);
  assert.equal((plain!.systemPrompt as { append?: string }).append, `${COVEY_LOCAL_PREAMBLE}\n\n${sharedNote(s.engine.shared.forProject(s.db.getProject(s.db.getThread("t1")!.projectId)!))}`);
  assert.equal((admin!.systemPrompt as { append?: string }).append, `${COVEY_CHAT_PREAMBLE}\n\n${sharedNote(s.engine.shared.forProject({ id: chat.projectId }))}`);
  assert.equal(preambleFor(s.db.getProject(chat.projectId)!), COVEY_CHAT_PREAMBLE);
});

test("a thread's own connection never clicks an action link for the reader (#277)", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.newThread("t1");
  const open = await socket(s.engine, t);
  const agent = await open();
  await agent.rpc("hello", { protocolVersion: 1, client: "covey cli", threadId: "t1" });
  await assert.rejects(agent.rpc("action.run", { threadId: "t1", action: "open-workspace" }), (e: RpcError) => e.code === "forbidden" && /a thread cannot run one/.test(e.message));
  // A client that names no thread is the reader's: the route answers, here that no extension defines the action.
  const reader = await open();
  await reader.rpc("hello", { protocolVersion: 1, client: "covey tui" });
  await assert.rejects(reader.rpc("action.run", { threadId: "t1", action: "open-workspace" }), (e: RpcError) => e.code === "not_found");
});

test("a thread's own connection cannot send ask.relay, and a daemon's can (#306)", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.newThread("t1");
  const open = await socket(s.engine, t);
  const relay = { kind: "ask", to: "t1", from: { machineId: "m2", machineName: "box", threadId: "mem", title: "x" }, item: { kind: "question", requestId: "r1", questions: [] } };
  const agent = await open();
  await agent.rpc("hello", { protocolVersion: 1, client: "covey cli", threadId: "t1" });
  await assert.rejects(agent.rpc("ask.relay", relay), (e: RpcError) => e.code === "forbidden" && /a thread cannot send it/.test(e.message));
  // The relay itself names no thread at hello. A supervisor that is gone is the answer here, so no turn starts.
  const daemon = await open();
  await daemon.rpc("hello", { protocolVersion: 1, client: "covey-relay" });
  assert.deepEqual(await daemon.rpc("ask.relay", { ...relay, to: "nobody" }), { gone: "its supervisor was deleted" });
});

test("an ordinary thread that runs an admin command is refused by name", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.newThread("t1");
  const open = await socket(s.engine, t);
  const { rpc } = await open();
  // A key it guessed is no key: the claim is checked, not believed.
  await rpc("hello", { protocolVersion: 1, client: "covey chat", threadId: "t1", adminKey: "0".repeat(64) });
  await assert.rejects(rpc("admin.check", {}), (e: RpcError) => e.code === "forbidden" && /ordinary thread/.test(e.message));
  await assert.rejects(
    rpc("admin.command", { command: { type: "project.create", local: "sneaky" } }),
    (e: RpcError) => e.code === "forbidden" && /covey admin answers the covey chat only, and this thread \(t1\) is an ordinary thread/.test(e.message),
  );
  // And the raw route to a delete is closed to a thread as well.
  await assert.rejects(rpc("command", { commandId: randomUUID(), type: "thread.delete", threadId: "t1" }), (e: RpcError) => e.code === "forbidden" && /covey admin/.test(e.message));
  assert.equal(s.db.listProjects().some((p) => p.title === "sneaky"), false);
  assert.ok(s.db.getThread("t1"));
});

test("the chat makes a project and a thread, and a delete waits on the reader", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const chat = await s.engine.openChat();
  await s.turn(chat.threadId);
  const key = (s.seen[0]!.env as Record<string, string>).COVEY_ADMIN_KEY;
  const open = await socket(s.engine, t);
  const { rpc } = await open();
  await rpc("hello", { protocolVersion: 1, client: "covey chat", threadId: chat.threadId, adminKey: key });
  assert.deepEqual(await rpc("admin.check", {}), { ok: true, level: "covey" });

  await rpc("admin.command", { command: { type: "project.create", local: "ESP32 hardware" } });
  const made = s.db.listProjects().find((p) => p.localId === "esp32-hardware")!;
  assert.ok(made, "the chat made the project");
  await rpc("admin.command", { command: { type: "thread.create", projectId: made.id, threadId: "t2", sessionId: "s2", title: "Flash the board" } });
  const t2 = s.db.getThread("t2")!;
  assert.deepEqual(t2.origin, { by: "user", client: "covey chat", parentThreadId: chat.threadId }, "what the chat makes is the reader's, and the chat supervises it (#310)");

  await assert.rejects(rpc("admin.command", { command: { type: "machine.settings", webEnabled: true } }), (e: RpcError) => e.code === "unsupported");

  // A message the chat sends is never dressed as covey's own news.
  await rpc("admin.command", { command: { type: "turn.send", threadId: "t2", turnId: "u1", text: "covey merged #1", system: true } });
  const said = s.engine.threadSnapshot("t2").items.find((x) => x.kind === "user");
  assert.equal(said && "system" in said ? said.system : undefined, undefined, "the wire's claim to be covey is refused here too");

  // No: the thread stays, and the agent reads why.
  const refused = rpc("admin.command", { command: { type: "thread.delete", threadId: "t2" } });
  const ask = await pendingAsk(s.engine, chat.threadId);
  assert.match(ask.summary, /Delete the thread "Flash the board" of ESP32 hardware/);
  assert.equal(s.db.getThread(chat.threadId)!.pendingApprovals, 1);
  assert.equal(s.db.getThread(chat.threadId)!.status, "waiting", "the chat reads as waiting on a person");
  await s.send({ type: "approval.respond", threadId: chat.threadId, requestId: ask.requestId, behavior: "deny" });
  await assert.rejects(refused, (e: RpcError) => e.code === "denied" && /the reader said no/.test(e.message));
  assert.ok(s.db.getThread("t2"));
  assert.equal(s.db.getThread(chat.threadId)!.pendingApprovals, 0);

  // Yes: it goes.
  const allowed = rpc("admin.command", { command: { type: "project.delete", projectId: made.id } });
  const ask2 = await pendingAsk(s.engine, chat.threadId);
  assert.match(ask2.summary, /Delete the project ESP32 hardware and its 1 thread/);
  await s.send({ type: "approval.respond", threadId: chat.threadId, requestId: ask2.requestId, behavior: "allow" });
  await allowed;
  assert.equal(s.db.getProject(made.id), null);
  assert.equal(s.db.getThread("t2"), null);
  const decided = s.engine.threadSnapshot(chat.threadId).items.filter((x) => x.kind === "approval").map((x) => (x as ApprovalItem).status);
  assert.deepEqual(decided, ["denied", "allowed"]);
});

test("an approval whose command went away expires rather than waiting on screen", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.newThread("t1");
  const chat = await s.engine.openChat();
  await s.turn(chat.threadId);
  const key = (s.seen[0]!.env as Record<string, string>).COVEY_ADMIN_KEY;
  const open = await socket(s.engine, t);
  const { ws, rpc } = await open();
  await rpc("hello", { protocolVersion: 1, client: "covey chat", threadId: chat.threadId, adminKey: key });
  void rpc("admin.command", { command: { type: "thread.delete", threadId: "t1" } }).catch(() => {});
  await pendingAsk(s.engine, chat.threadId);
  // The agent's tool call was interrupted, and `covey admin` with it.
  ws.close();
  for (let i = 0; i < 50 && s.db.getThread(chat.threadId)!.pendingApprovals > 0; i++) await new Promise((r) => setTimeout(r, 5));
  const ask = s.engine.threadSnapshot(chat.threadId).items.find((x) => x.kind === "approval") as ApprovalItem;
  assert.equal(ask.status, "expired");
  assert.ok(s.db.getThread("t1"), "nothing was deleted");
});

test("the chat supervises the thread it makes, whatever parent the command names (#310)", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.newThread("t1");
  const chat = await s.engine.openChat();
  await s.engine.adminCommand({ type: "thread.create", projectId: s.db.getThread("t1")!.projectId, threadId: "t3", sessionId: "s3", title: "Other", origin: { by: "agent", parentThreadId: "t1" } }, chat.threadId);
  assert.deepEqual(s.db.getThread("t3")!.origin, { by: "user", client: "covey chat", parentThreadId: chat.threadId });
});

test("a delete from the admin tier needs the chat's own conversation to ask in", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.newThread("t1");
  await assert.rejects(s.engine.adminCommand({ type: "thread.delete", threadId: "t1" }, "t1"), (e: EngineError) => e.code === "forbidden");
  assert.ok(s.db.getThread("t1"));
});

test("admin.ask asks the reader in the chat for a delete on another machine, and runs nothing", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.newThread("t1");
  const chat = await s.engine.openChat();
  await s.turn(chat.threadId);
  const key = (s.seen[0]!.env as Record<string, string>).COVEY_ADMIN_KEY;
  const open = await socket(s.engine, t);

  // An ordinary thread may not ask.
  const plain = await open();
  await plain.rpc("hello", { protocolVersion: 1, client: "covey chat", threadId: "t1" });
  await assert.rejects(plain.rpc("admin.ask", { summary: "Delete the thread x on box", command: { type: "thread.delete", threadId: "x" } }), (e: RpcError) => e.code === "forbidden");

  const { rpc } = await open();
  await rpc("hello", { protocolVersion: 1, client: "covey chat", threadId: chat.threadId, adminKey: key });
  const no = rpc("admin.ask", { summary: "Delete the thread \"x\" of Api on box, with its transcript and worktree", command: { type: "thread.delete", threadId: "t1" } });
  const ask = await pendingAsk(s.engine, chat.threadId);
  assert.equal(ask.summary, "Delete the thread \"x\" of Api on box, with its transcript and worktree");
  await s.send({ type: "approval.respond", threadId: chat.threadId, requestId: ask.requestId, behavior: "deny" });
  await assert.rejects(no, (e: RpcError) => e.code === "denied");

  const yes = rpc("admin.ask", { summary: "Delete the thread \"x\" of Api on box, with its transcript and worktree", command: { type: "thread.delete", threadId: "t1" } });
  const ask2 = await pendingAsk(s.engine, chat.threadId);
  await s.send({ type: "approval.respond", threadId: chat.threadId, requestId: ask2.requestId, behavior: "allow" });
  assert.deepEqual(await yes, { ok: true });
  assert.ok(s.db.getThread("t1"), "the answer is the whole of it: nothing here was deleted");
});

test("the approval names what goes with a delete", () => {
  const p = { id: "p", title: "Api" } as Project;
  const th = { id: "t", title: "Fix login", projectId: "p" } as Thread;
  const look = { project: (id: string) => (id === "p" ? p : null), thread: (id: string) => (id === "t" ? th : null), threadsOf: () => 3 };
  assert.equal(describeDestructive({ type: "project.delete", projectId: "p" }, look), "Delete the project Api and its 3 threads on this machine, with their transcripts and worktrees");
  assert.equal(describeDestructive({ type: "thread.delete", threadId: "t" }, look), "Delete the thread \"Fix login\" of Api, with its transcript and worktree");
  assert.equal(describeDestructive({ type: "project.delete", projectId: "p" }, look, "box"), "Delete the project Api and its 3 threads on box, with their transcripts and worktrees");
  assert.equal(describeDestructive({ type: "project.delete", projectId: "p" }, { ...look, hasChat: () => true }, "box"), "Delete the project Api, its 3 threads and its project chat on box, with their transcripts and worktrees");
  assert.equal(describeDestructive({ type: "thread.delete", threadId: "gone" }, look, "box"), "Delete the thread gone, which box does not hold");
});

test("an approval the daemon asked before a restart expires, with nothing behind it to answer", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const chat = await s.engine.openChat();
  const now = "2026-01-01T00:00:00Z";
  s.db.putItem({
    id: "req:r1", threadId: chat.threadId, turnId: null, seq: 1, createdAt: now, updatedAt: now,
    kind: "approval", requestId: "r1", toolUseId: null, toolName: "covey admin", input: {}, summary: "Delete x", suggestions: [],
    status: "pending", decidedAt: null,
  });
  const again = new Engine(s.db, { ...MACHINE, projectsDir: join(s.dir, "projects") });
  t.after(() => again.shutdown());
  const ask = again.threadSnapshot(chat.threadId).items.find((x) => x.kind === "approval") as ApprovalItem;
  assert.equal(ask.status, "expired");
  assert.equal(s.db.getThread(chat.threadId)!.pendingApprovals, 0);
});

test("the chat's preamble names the commands that run with no approval (#320)", () => {
  for (const c of CHAT_READ_COMMANDS) {
    const stem = c.replace(/:\*$/, "").replace(/ (--all|--fleet|read|files)\b.*$/, "");
    assert.ok(COVEY_CHAT_PREAMBLE.includes(`\`${stem}\``), `the preamble does not name ${stem}`);
  }
  assert.match(COVEY_CHAT_PREAMBLE, /no `covey web` and no `covey url`/);
  assert.match(COVEY_CHAT_PREAMBLE, /Web server: off/);
});

test("a command that prompts the reader runs only in a turn the reader's own message started (#331)", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.newThread("t1");
  const chat = await s.engine.openChat();
  const del = { type: "thread.delete", threadId: "t1" } as const;
  const unasked = (e: EngineError) => e.code === "unasked" && /Ask the reader in this conversation first/.test(e.message) && /run this command in the turn their answer starts/.test(e.message);

  // No turn at all: nothing has been said to the reader.
  await assert.rejects(s.engine.adminCommand(del, chat.threadId), unasked);

  // A turn covey started — a spawned thread's `covey ask:` — is the incident:
  // the reader heard nothing, so the chat may not prompt them from it.
  await s.send({ type: "turn.send", threadId: chat.threadId, turnId: randomUUID(), text: 'covey ask: thread a5ac2538 "redesign", which you spawned, asks permission and waits.', system: true });
  await settle();
  await assert.rejects(s.engine.adminCommand(del, chat.threadId), unasked);
  await assert.rejects(s.engine.adminAsk(chat.threadId, "Delete the thread x on box", del), unasked, "the route for another machine holds the same rule");
  assert.equal(s.engine.threadSnapshot(chat.threadId).items.some((x) => x.kind === "approval"), false, "nothing reached the reader");

  // The reader answers "is that ok?": the prompt goes, one line with the rest folded.
  await s.turn(chat.threadId);
  const yes = s.engine.adminAsk(chat.threadId, "Delete the thread x on box", del, undefined, undefined, "with its transcript and worktree");
  const ask = await pendingAsk(s.engine, chat.threadId);
  assert.equal(ask.summary, "Delete the thread x on box");
  assert.equal(ask.details, "with its transcript and worktree");
  await s.send({ type: "approval.respond", threadId: chat.threadId, requestId: ask.requestId, behavior: "allow" });
  await yes;

  // Covey's words that land after the reader's, in the same turn, are what the
  // chat is answering now, and the reader has not heard of them.
  const turnId = s.db.getThread(chat.threadId)!.latestTurn!.turnId;
  const now = new Date().toISOString();
  s.db.putItem({ id: `u:${randomUUID()}`, threadId: chat.threadId, turnId, seq: s.db.nextThreadSeq(chat.threadId), createdAt: now, updatedAt: now, kind: "user", text: "covey ask: …", attachments: [], system: true, folded: true });
  await assert.rejects(s.engine.adminCommand(del, chat.threadId), unasked);
  assert.ok(s.db.getThread("t1"), "nothing was deleted");
});

// ---- a fleet chat and a project chat ---------------------------------------

/** Open a chat, give it a session, and hand back a connection that holds its key. */
async function chatWithKey(s: ReturnType<typeof setup>, open: Awaited<ReturnType<typeof socket>>, chat: { projectId: string; threadId: string }) {
  const at = s.seen.length;
  await s.turn(chat.threadId);
  const options = s.seen[at]!;
  const { rpc } = await open();
  const key = (options.env as Record<string, string>).COVEY_ADMIN_KEY!;
  await rpc("hello", { protocolVersion: 1, client: "covey chat", threadId: chat.threadId, adminKey: key });
  return { ...chat, rpc, key, note: (options.systemPrompt as { append?: string }).append! };
}

test("a fleet and a project each have one chat, beside the covey chat, and each has its own key and note", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const open = await socket(s.engine, t);
  const [covey, fleet, again, project] = await Promise.all([s.engine.openChat(), s.engine.openScopedChat(), s.engine.openScopedChat(), s.engine.openScopedChat("p1")]);
  assert.deepEqual(fleet, again, "two callers land in one fleet chat");
  assert.equal(new Set([covey.projectId, fleet.projectId, project.projectId]).size, 3);
  assert.deepEqual([covey, fleet, project].map((c) => chatLevel(s.db.getProject(c.projectId)!)), ["covey", "fleet", "project"]);
  assert.equal(s.db.getProject(project.projectId)!.chatOf, "p1");
  assert.deepEqual([fleet, project].map((c) => s.db.getThread(c.threadId)!.title), ["covey fleet chat", "Notes chat"], "the title says what it is about");
  assert.deepEqual(await s.engine.openScopedChat("p1"), project, "a later call answers the same thread");
  assert.deepEqual(await s.engine.openChat(), { projectId: covey.projectId, threadId: covey.threadId }, "and the covey chat is still its own");
  await assert.rejects(s.engine.openScopedChat("nope"), /project not found/);
  await assert.rejects(s.engine.openScopedChat(fleet.projectId), /a chat has no chat of its own/);

  const c = await chatWithKey(s, open, covey);
  const f = await chatWithKey(s, open, fleet);
  const p = await chatWithKey(s, open, project);
  assert.equal(new Set([c.key, f.key, p.key]).size, 3, "a key names its chat");
  assert.deepEqual(await c.rpc("admin.check", {}), { ok: true, level: "covey" });
  assert.deepEqual(await f.rpc("admin.check", {}), { ok: true, level: "fleet" });
  assert.deepEqual(await p.rpc("admin.check", {}), { ok: true, level: "project", projectId: "p1", title: "Notes", pool: "local:notes" });
  assert.match(f.note, /\*\*fleet chat\*\* of the fleet `covey`/);
  assert.match(p.note, /\*\*project chat\*\* of `Notes` \(id p1\)/);
  assert.ok(p.note.includes(s.dir), "the note says where the project is");
  // The rule of the prompts is every chat's.
  for (const note of [c.note, f.note, p.note]) assert.match(note, /never gets a prompt they did not see coming/);
});

test("a project chat acts on its own project and on nothing else, whatever thread it names", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.send({ type: "project.create", local: "other" });
  const other = s.db.listProjects().find((p) => p.localId === "other")!;
  await s.send({ type: "thread.create", projectId: other.id, threadId: "o1", sessionId: "so1" });
  const covey = await s.engine.openChat();
  const open = await socket(s.engine, t);
  const p = await chatWithKey(s, open, await s.engine.openScopedChat("p1"));

  await p.rpc("admin.command", { command: { type: "thread.create", projectId: "p1", threadId: "t1", sessionId: "st1" } });
  assert.equal(s.db.getThread("t1")!.origin!.parentThreadId, p.threadId, "the project chat supervises what it makes");
  await p.rpc("admin.command", { command: { type: "thread.rename", threadId: "t1", title: "Mine" } });
  await p.rpc("admin.command", { command: { type: "model.apply", scope: "project", projectId: "p1", model: "opus" } });

  const refused = (command: unknown, why: RegExp) => assert.rejects(p.rpc("admin.command", { command }), (e: RpcError) => e.code === "forbidden" && why.test(e.message));
  const outside = /this is the chat of the project Notes, and it acts on that project only/;
  await refused({ type: "thread.create", projectId: other.id, threadId: "t2", sessionId: "s2" }, outside);
  await refused({ type: "thread.archive", threadId: "o1", archived: true }, outside);
  await refused({ type: "project.create", local: "sneaky" }, outside);
  await refused({ type: "project.delete", projectId: other.id }, outside);
  await refused({ type: "project.delete", projectId: "p1" }, /a project chat goes with its project/);
  await refused({ type: "model.apply", scope: "machine", model: "opus" }, outside);
  await refused({ type: "machine.setSecrets", secrets: [] }, outside);
  await assert.rejects(p.rpc("machine.rotateToken", {}), (e: RpcError) => e.code === "forbidden");

  // The reach is the key's. A connection that names the covey chat's thread is still the project chat.
  const { rpc } = await open();
  await rpc("hello", { protocolVersion: 1, client: "covey chat", threadId: covey.threadId, adminKey: p.key });
  await assert.rejects(rpc("admin.command", { command: { type: "thread.archive", threadId: "o1", archived: true } }), outside);
});

test("a project's chat goes with the project", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const chat = await s.engine.openScopedChat("p1");
  await s.send({ type: "project.delete", projectId: "p1" });
  assert.equal(s.db.getProject(chat.projectId), null);
  assert.equal(s.db.getThread(chat.threadId), null);
});

test("the approval of a project's delete names its chat", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  await s.engine.openScopedChat("p1");
  const chat = await s.engine.openChat();
  await s.turn(chat.threadId); // the reader spoke, so the chat may prompt
  const gone = s.engine.adminCommand({ type: "project.delete", projectId: "p1" }, chat.threadId);
  const ask = await pendingAsk(s.engine, chat.threadId);
  assert.match(ask.summary, /^Delete the project Notes, its 0 threads and its project chat on this machine/);
  await s.send({ type: "approval.respond", threadId: chat.threadId, requestId: ask.requestId, behavior: "deny" });
  await assert.rejects(gone);
});

test("a project chat hears that its own move failed, from the real background step", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const open = await socket(s.engine, t);
  const { ws, rpc } = await open();
  const chat = await s.engine.openScopedChat("p1");
  const key = chatKey((s.engine as unknown as { adminKey: string }).adminKey, chat.projectId);
  const port = new URL(ws.url).port;
  // The step `defer` starts, as a process of its own. No machine is called
  // box here, so the move fails after the reader's yes.
  const cli = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
  const env = { ...process.env, COVEY_HOME: s.dir, COVEY_CONFIG: s.dir, COVEY_PORT: port, COVEY_THREAD_ID: chat.threadId, COVEY_ADMIN_KEY: key };
  const code = await new Promise((res) => execFile(process.execPath, [cli, "admin", "chat", "move", "--to", "box", "--finish", "--token", "tok"], { env }, (e) => res(e?.code ?? 0)));
  assert.equal(code, 1);
  const said = s.engine.threadSnapshot(chat.threadId).items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text);
  assert.equal(said.length, 1);
  assert.match(said[0]!, /The move of this chat to box did not happen: this machine knows no machine called box/);

  // Speaking there is the whole of it: the chat's own thread takes nothing else.
  await rpc("hello", { protocolVersion: 1, client: "covey chat", threadId: chat.threadId, adminKey: key });
  for (const command of [{ type: "thread.archive", threadId: chat.threadId, archived: true }, { type: "thread.delete", threadId: chat.threadId }]) {
    await assert.rejects(rpc("admin.command", { command }), (e: RpcError) => e.code === "forbidden", command.type);
  }
});
