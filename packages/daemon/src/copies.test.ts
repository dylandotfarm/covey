/**
 * The copies of the fleet's conversations, between two real engines. The link
 * between them answers with each engine's own methods, and `cut` takes it away,
 * which is what a tailnet that goes down looks like from both ends.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { chatTarget } from "@covey/client";
import { isChatProject, type MachineInfo, type Thread, type TimelineItem } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import type { CopySync } from "./copySync.js";
import { git, scratchRemote } from "./scratch.js";

const info = (id: string, fleet: string | null): MachineInfo => ({
  machineId: id, name: id, os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0", protocolVersion: 1,
  capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null, fleet },
});

interface Seen { options: Options; prompts: string[] }

function fakeQuery(prompt: AsyncIterable<SDKUserMessage>, options: Options, seen: Seen[]): Query {
  const s: Seen = { options, prompts: [] };
  seen.push(s);
  let stop: (() => void) | null = null;
  options.abortController?.signal.addEventListener("abort", () => stop?.());
  void (async () => { for await (const m of prompt) s.prompts.push(JSON.stringify(m.message.content)); })();
  return {
    async *[Symbol.asyncIterator]() { await new Promise<void>((r) => (stop = r)); },
    supportedCommands: async () => [], interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {}, backgroundTasks: async () => true,
  } as unknown as Query;
}

/** The machines of one test, and the network between them. */
function fleet(t: TestContext) {
  const engines = new Map<string, Engine>();
  const net = { up: true, away: new Set<string>(), dials: [] as string[] };
  let clock = Date.now();
  const machine = (id: string, inFleet: string | null = null) => {
    const dir = mkdtempSync(join(tmpdir(), `covey-copies-${id}-`));
    const db = new Db(dir);
    const seen: Seen[] = [];
    const engine = new Engine(db, { ...info(id, inFleet), projectsDir: join(dir, "projects") }, {
      copiesDir: dir, now: () => clock, spawn: ({ prompt, options }) => fakeQuery(prompt, options, seen),
      peers: () => [...engines.keys()].filter((k) => k !== id).map((k) => ({ name: k, url: `ws://${k}`, machineId: k })),
      copyConnect: async (url) => {
        const host = new URL(url).hostname;
        const at = engines.get(host)!;
        const up = () => net.up && !net.away.has(host) && !net.away.has(id);
        net.dials.push(host);
        const call = async (method: string, p: never) => {
          if (!up()) throw new Error("connection refused");
          const q = p as { since: number; store?: string; threadId: string; cursor: number; epoch?: string; machineId: string; newThreadId: string; seq: number; running: boolean };
          switch (method) {
            case "hello": return at.machine;
            case "sync.changes": return at.syncChanges(q.since, q.store);
            case "sync.items": return at.syncPart("items", q);
            case "sync.transcript": return at.syncPart("transcript", q);
            case "copy.settle": return at.copySettle(q);
          }
          throw new Error(`unexpected ${method}`);
        };
        if (!up()) throw new Error("connection refused");
        return { call: call as (m: string, p: unknown) => Promise<unknown>, close() {} };
      },
    });
    engines.set(id, engine);
    t.after(() => { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); });
    const sync = async () => { clock += 60_000; await (engine as unknown as { copySync: CopySync }).copySync.tick(); };
    return { id, dir, db, engine, seen, sync };
  };
  return { net, machine };
}

type Machine = ReturnType<ReturnType<typeof fleet>["machine"]>;

function say(m: Machine, threadId: string, id: string, text: string, kind: "assistant" | "note" = "assistant"): void {
  const now = new Date().toISOString();
  const base = { id, threadId, turnId: null, seq: m.db.getItem(id)?.seq ?? m.db.nextThreadSeq(threadId), createdAt: now, updatedAt: now };
  m.db.putItem((kind === "note" ? { ...base, kind, tone: "info", text } : { ...base, kind, text, streaming: false }) as TimelineItem);
}

const line = (text: string, cwd: string) => ({ type: "assistant", uuid: randomUUID(), cwd, message: { role: "assistant", content: text } });
const words = (m: Machine, threadId: string) => m.db.allItems(threadId).flatMap((i) => (i.kind === "assistant" ? [i.text] : []));

async function until(ok: () => boolean) {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), "it happened in time");
}

/** A thread with work on `m`, in a project of `url`. */
async function threadOn(m: Machine, url: string): Promise<Thread> {
  if (m.db.listProjects().length === 0) await m.engine.dispatch({ commandId: randomUUID(), type: "project.create", url, title: "app" });
  const threadId = randomUUID();
  await m.engine.dispatch({ commandId: randomUUID(), type: "thread.create", projectId: m.db.listProjects()[0]!.id, threadId, sessionId: randomUUID(), title: "work" });
  const th = m.db.getThread(threadId)!;
  say(m, threadId, `${threadId}-1`, "one");
  m.db.appendTranscript(threadId, th.sessionId, "", [line("one", th.worktreePath!)]);
  m.db.appendTranscript(threadId, th.sessionId, "agent-1", [line("inside a subagent", th.worktreePath!)]);
  return th;
}

test("a copy follows a conversation: new items, changed items, a revert, a delete", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  await laptop.sync();
  const read = () => laptop.engine.copyThread("box", th.id).items.flatMap((i) => (i.kind === "assistant" ? [i.text] : []));
  assert.deepEqual(read(), ["one"]);
  say(box, th.id, `${th.id}-1`, "one, and more");
  say(box, th.id, `${th.id}-2`, "two");
  box.db.appendTranscript(th.id, th.sessionId, "", [line("two", th.worktreePath!)]);
  await laptop.sync();
  assert.deepEqual(read(), ["one, and more", "two"]);
  assert.equal(laptop.engine.copies!.transcript("box", th.id).length, 2, "the main transcript, with no line of the subagent");

  // A revert takes rows away, and the freed rowids may come back for other words.
  box.db.deleteItemsFrom(th.id, box.db.getItem(`${th.id}-2`)!.seq);
  say(box, th.id, `${th.id}-3`, "three");
  await laptop.sync();
  assert.deepEqual(read(), ["one, and more", "three"]);
  assert.equal(laptop.engine.copyStatus().sources[0]!.behind, 0);
  assert.ok(laptop.engine.copyStatus().sources[0]!.syncedAt);

  await box.engine.dispatch({ commandId: randomUUID(), type: "thread.delete", threadId: th.id });
  await laptop.sync();
  assert.equal(laptop.engine.copyShell("box").threads.length, 0);
});

test("a long conversation arrives in parts, and in order", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  const big = "x".repeat(900_000);
  for (let i = 0; i < 7; i++) { say(box, th.id, `b${i}`, `${i}${big}`); box.db.appendTranscript(th.id, th.sessionId, "", [line(`${i}${big}`, "/w")]); }
  await laptop.sync();
  assert.deepEqual(laptop.engine.copies!.transcript("box", th.id).map((e) => (e.message as { content: string }).content.slice(0, 1)), ["o", "0", "1", "2", "3", "4", "5", "6"]);
  const page = laptop.engine.copyThread("box", th.id, 3);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.items.map((i) => (i as { text: string }).text[0]), ["4", "5", "6"]);
});

test("a machine of another fleet keeps no copy, and one that joins another fleet loses it", async (t) => {
  const f = fleet(t); const [box, home] = [f.machine("box", "work"), f.machine("home", null)];
  const remote = await scratchRemote(); t.after(remote.drop);
  await threadOn(box, remote.url);
  await home.sync();
  assert.deepEqual(home.engine.copyStatus().sources, []);
  home.engine.machine.settings.fleet = "work";
  await home.sync();
  assert.equal(home.engine.copyStatus().sources[0]?.threads, 1);
  box.engine.machine.settings.fleet = null;
  await home.sync();
  assert.deepEqual(home.engine.copyStatus().sources, []);
});

test("a machine that is away is continued here, and puts its copy away when it is back", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  await git(th.worktreePath!, "push", "-q", "origin", `HEAD:${th.branch}`);
  await laptop.sync();
  f.net.up = false;

  // Two clients that ask together get one thread.
  const [a, b] = await Promise.all([laptop.engine.continueCopy("box", th.id), laptop.engine.continueCopy("box", th.id)]);
  assert.equal(a.threadId, b.threadId);
  const mine = laptop.db.getThread(a.threadId)!;
  assert.equal(mine.branch, th.branch, "the pushed branch came from origin");
  assert.deepEqual(words(laptop, mine.id), ["one"]);
  assert.equal((laptop.db.loadTranscript(mine.id, mine.sessionId, "")![0] as { cwd: string }).cwd, mine.worktreePath, "the transcript names the worktree here");
  assert.equal(laptop.engine.copyShell("box").threads[0]!.movedTo?.threadId, mine.id, "no client paints the copy beside the thread");

  // The agent resumes, and is told where it is.
  await laptop.engine.dispatch({ commandId: randomUUID(), type: "turn.send", threadId: mine.id, turnId: randomUUID(), text: "go on" });
  await until(() => laptop.seen[0]?.prompts.length === 1);
  assert.equal(laptop.seen[0]!.options.resume, mine.sessionId);
  assert.match(laptop.seen[0]!.prompts[0]!, /was on the machine box.*go on/s);

  // A note of covey and an item written again are not work of box.
  say(box, th.id, "n", "a note", "note");
  say(box, th.id, `${th.id}-1`, "one");
  f.net.up = true;
  await laptop.sync();
  assert.deepEqual(box.db.getThread(th.id)!.movedTo, { machineId: "laptop", threadId: mine.id });
  assert.equal(laptop.db.getThread(mine.id)!.continuedFrom!.settled, "moved");
  await laptop.sync();
  assert.equal(laptop.engine.copyShell("box").threads.length, 0);
});

test("when both machines went on, both conversations stay", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  await laptop.sync();
  f.net.up = false;
  const { threadId } = await laptop.engine.continueCopy("box", th.id);
  say(box, th.id, "more", "box went on");
  f.net.up = true;
  await laptop.sync();
  assert.equal(box.db.getThread(th.id)!.movedTo, null);
  assert.equal(laptop.db.getThread(threadId)!.continuedFrom!.settled, "diverged");
  await laptop.sync();
  assert.equal(laptop.engine.copyShell("box").threads[0]!.movedTo, null);
  assert.ok(box.db.allItems(th.id).some((i) => i.kind === "note" && i.text.includes(`covey threads read ${threadId.slice(0, 8)}`)));
});

test("an archived conversation is copied as words, and the agent reads them from a file", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  await box.engine.dispatch({ commandId: randomUUID(), type: "thread.archive", threadId: th.id, archived: true });
  await laptop.sync();
  assert.equal(laptop.engine.copies!.transcript("box", th.id).length, 0);
  const { threadId } = await laptop.engine.continueCopy("box", th.id);
  const mine = laptop.db.getThread(threadId)!;
  assert.equal(mine.archivedAt, null);
  const file = /Read them first: (.*)/.exec(mine.continuedFrom!.preface!)![1]!;
  assert.match(readFileSync(file, "utf8"), /## The agent\n\none/);
});

test("a chat goes on here, and one machine holds it after", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const chat = await box.engine.openChat();
  say(box, chat.threadId, "c1", "hello from the chat");
  await laptop.sync();
  f.net.up = false;
  const { threadId } = await laptop.engine.continueCopy("box", chat.threadId);
  assert.deepEqual(words(laptop, threadId), ["hello from the chat"]);
  assert.ok(isChatProject(laptop.db.getProject(laptop.db.getThread(threadId)!.projectId)!));
  const target = (boxUp: boolean, projects = box.db.listProjects()) => chatTarget([
    { key: "box", connected: boxUp, fleet: "covey", projects }, { key: "laptop", connected: true, fleet: "covey", projects: laptop.db.listProjects() },
  ], "covey");
  assert.deepEqual(target(false, laptop.engine.copyShell("box").projects), { kind: "open", key: "laptop" });
  // Box said something alone, and a chat still has one holder.
  say(box, chat.threadId, "c2", "alone");
  f.net.up = true;
  await laptop.sync();
  assert.deepEqual(target(true), { kind: "open", key: "laptop" });
  assert.deepEqual(words(box, chat.threadId), ["hello from the chat", "alone"], "nothing box wrote is lost");
  // Opened on box again, box holds one again.
  await box.engine.openChat();
  assert.equal(box.db.listProjects().find(isChatProject)!.movedTo, undefined);
});

test("a third machine does not continue what another one continued, and names it", async (t) => {
  const f = fleet(t); const [box, mac, pi] = [f.machine("box"), f.machine("mac"), f.machine("pi")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  const chat = await box.engine.openChat();
  say(box, chat.threadId, "c1", "hello");
  await mac.sync(); await pi.sync();
  f.net.away.add("box");
  const { threadId } = await mac.engine.continueCopy("box", th.id);
  await mac.engine.continueCopy("box", chat.threadId);
  await pi.sync();
  const shell = pi.engine.copyShell("box");
  assert.deepEqual(shell.threads.find((x) => x.id === th.id)!.movedTo, { machineId: "mac", threadId });
  assert.deepEqual(shell.projects.find(isChatProject)!.movedTo, { machineId: "mac" });
  await assert.rejects(pi.engine.continueCopy("box", th.id), /already went on on mac/);
  // Mac goes away too: its own thread is the one to go on with.
  f.net.away.add("mac");
  const next = await pi.engine.continueCopy("mac", threadId);
  assert.deepEqual(words(pi, next.threadId), ["one"]);
});

test("two machines that went on unseen: the first to settle has it, and the second takes no watch over", async (t) => {
  const f = fleet(t); const [box, mac, pi] = [f.machine("box"), f.machine("mac"), f.machine("pi")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  box.db.putThread({ ...box.db.getThread(th.id)!, watch: { number: 7, state: "watching" } as NonNullable<Thread["watch"]> });
  const chat = await box.engine.openChat();
  say(box, chat.threadId, "c1", "hello");
  await mac.sync(); await pi.sync();
  f.net.up = false;
  const onMac = (await mac.engine.continueCopy("box", th.id)).threadId;
  const onPi = (await pi.engine.continueCopy("box", th.id)).threadId;
  const macChat = (await mac.engine.continueCopy("box", chat.threadId)).threadId;
  const piChat = (await pi.engine.continueCopy("box", chat.threadId)).threadId;
  f.net.up = true;
  await mac.sync(); await pi.sync();
  assert.equal(mac.db.getThread(onMac)!.watch!.state, "watching");
  const second = pi.db.getThread(onPi)!;
  assert.equal(second.continuedFrom!.settled, "gone");
  assert.equal(second.watch!.state, "dropped");
  const said = pi.db.allItems(onPi).flatMap((i) => (i.kind === "note" ? [i.text] : [])).at(-1)!;
  assert.match(said, new RegExp(`went on on mac too.*covey threads read ${onMac.slice(0, 8)}.*covey pr watch 7`));
  assert.doesNotMatch(said, /put its copy/);
  assert.equal(second.movedTo, null, "both conversations stay");
  // A chat has one holder.
  assert.deepEqual(pi.db.getThread(piChat)!.movedTo, { machineId: "mac", threadId: macChat });
  assert.equal(pi.db.listProjects().find(isChatProject)!.movedTo?.machineId, "mac");
  assert.equal(mac.db.listProjects().find(isChatProject)!.movedTo, undefined);
});

test("an answer that was lost is asked for again, and the machine that has the conversation keeps it", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  const ask = { threadId: th.id, machineId: "laptop", newThreadId: "new", seq: 99, running: false };
  await laptop.sync();
  assert.deepEqual(box.engine.copySettle(ask), { state: "moved" });
  assert.deepEqual(box.engine.copySettle(ask), { state: "moved" });
  assert.deepEqual(box.engine.copySettle({ ...ask, newThreadId: "other" }), { state: "gone", movedTo: { machineId: "laptop", machineName: "laptop", threadId: "new" } });
});

test("after both went on, a second continue brings the newer words and leaves the first thread whole", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  box.db.putItem({ ...box.db.getItem(`${th.id}-1`)!, groupId: `${th.id}-1` });
  await laptop.sync();
  f.net.up = false;
  const first = (await laptop.engine.continueCopy("box", th.id)).threadId;
  say(box, th.id, "more", "box went on");
  f.net.up = true;
  await laptop.sync(); await laptop.sync();
  f.net.up = false;
  const second = (await laptop.engine.continueCopy("box", th.id)).threadId;
  assert.notEqual(second, first);
  assert.deepEqual(words(laptop, second), ["one", "box went on"]);
  assert.deepEqual(words(laptop, first), ["one"], "the first thread keeps its rows");
  const head = laptop.db.allItems(second).find((i) => i.kind === "assistant")!;
  assert.notEqual(head.id, `${th.id}-1`);
  assert.equal(head.groupId, head.id, "a chain follows its first item to the new id");
  // The two share a session id, and a delete of one leaves the transcript of the other.
  await laptop.engine.dispatch({ commandId: randomUUID(), type: "thread.delete", threadId: second });
  const mine = laptop.db.getThread(first)!;
  assert.equal(laptop.db.loadTranscript(first, mine.sessionId, "")?.length, 1);
});

test("a thread that was archived here is continued again, and both keep their items", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  await laptop.sync();
  f.net.up = false;
  const first = (await laptop.engine.continueCopy("box", th.id)).threadId;
  await laptop.engine.dispatch({ commandId: randomUUID(), type: "thread.archive", threadId: first, archived: true });
  const second = (await laptop.engine.continueCopy("box", th.id)).threadId;
  assert.notEqual(second, first);
  assert.deepEqual([words(laptop, first), words(laptop, second)], [["one"], ["one"]]);
});

test("with the copies switched off, a conversation that went on still settles", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  await laptop.sync();
  f.net.up = false;
  const { threadId } = await laptop.engine.continueCopy("box", th.id);
  laptop.engine.machine.settings.keepCopies = false;
  f.net.up = true;
  await laptop.sync();
  assert.equal(box.db.getThread(th.id)!.movedTo?.threadId, threadId);
  f.net.dials.length = 0;
  await laptop.sync(); await laptop.sync();
  assert.deepEqual(f.net.dials, [], "nothing is owed, so nothing is dialled");
});

test("a clear takes the words about the old machine away", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  await laptop.sync();
  const { threadId } = await laptop.engine.continueCopy("box", th.id);
  assert.ok(laptop.db.getThread(threadId)!.continuedFrom!.preface);
  await laptop.engine.dispatch({ commandId: randomUUID(), type: "thread.clear", threadId });
  assert.equal(laptop.db.getThread(threadId)!.continuedFrom!.preface, null);
});

test("a database that came back from a backup is copied again", async (t) => {
  const f = fleet(t); const [box, laptop] = [f.machine("box"), f.machine("laptop")];
  const remote = await scratchRemote(); t.after(remote.drop);
  const th = await threadOn(box, remote.url);
  const gone = await threadOn(box, remote.url);
  await laptop.sync();
  // What a restore looks like from outside: the same store, lower revisions and other rows.
  say(box, th.id, `${th.id}-1`, "from the backup");
  await box.engine.dispatch({ commandId: randomUUID(), type: "thread.delete", threadId: gone.id });
  box.db.sql.exec("UPDATE sync_heads SET rev = rev - (SELECT MIN(rev) FROM sync_heads) + 1, epoch = 0; DELETE FROM sync_heads WHERE kind = 'thread' AND id NOT IN (SELECT id FROM threads)");
  laptop.engine.copies!.sql.exec("UPDATE sources SET rev = 100000");
  await laptop.sync();
  assert.deepEqual(laptop.engine.copyThread("box", th.id).items.flatMap((i) => (i.kind === "assistant" ? [i.text] : [])), ["from the backup"]);
  assert.deepEqual(laptop.engine.copyShell("box").threads.map((x) => x.id), [th.id]);
  assert.equal(laptop.engine.copyStatus().sources[0]!.behind, 0);
});

test("a machine of another fleet is not dialled at every tick", async (t) => {
  const f = fleet(t); const [, home] = [f.machine("box", "work"), f.machine("home", null)];
  await home.sync(); await home.sync(); await home.sync();
  assert.equal(f.net.dials.length, 1);
});
