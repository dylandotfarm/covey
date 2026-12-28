/**
 * `covey admin`, the covey chat's shell (#247).
 *
 * The parser and `adminCommands` are pure, so each spelling is proven to send
 * the ordinary command it stands for. The gate itself is the daemon's and is
 * proven in `packages/daemon/src/chat.test.ts`: nothing here could hold it,
 * because a check in the CLI is a check a program skips.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AdminReach, Command, Project, Thread } from "@covey/protocol";
import { cleanRemote } from "@covey/client";
import { NO_WEB, SERVES_WEB, adminCommands, findProject, parseAdminArgs, renderProjects, runAdmin, type AdminRequest, type AdminSnapshot, type AdminVerb } from "./admin.js";
import type { Rpc } from "./loop.js";

const parse = (line: string, io = {}) => parseAdminArgs(line.split(" "), io);
const request = (line: string, io = {}) => { const r = parse(line, io); assert.ok("request" in r, `${line}: ${JSON.stringify(r)}`); return r.request; };
const error = (line: string, io = {}) => { const r = parse(line, io); assert.ok("error" in r, `${line} parsed`); return r.error; };

const SNAP: AdminSnapshot = {
  projects: [
    { id: "0c4a-chat", title: "covey", kind: "local", localId: ".covey", repositoryIdentity: null } as unknown as Project,
    { id: "9f1e2d3c-notes", title: "Notes", kind: "local", localId: "notes", repositoryIdentity: null } as unknown as Project,
    { id: "9f77aaaa-api", title: "api", kind: "clone", repositoryIdentity: "github.com/me/api" } as unknown as Project,
  ],
  threads: [
    { id: "4f21aaaa", projectId: "9f1e2d3c-notes", title: "shopping", archivedAt: null, movedTo: null } as unknown as Thread,
    { id: "4f22bbbb", projectId: "9f1e2d3c-notes", title: "errands", archivedAt: null, movedTo: null } as unknown as Thread,
  ],
};

let n = 0;
const ids = () => `id-${++n}`;
const commands = (line: string, io = {}) => {
  const steps = adminCommands(request(line, io) as Exclude<AdminVerb, { kind: "projects" | "machines" | "thread.move" | "project.copy" | "chat.move" | "token.rotate" }>, SNAP, ids);
  assert.ok(Array.isArray(steps), JSON.stringify(steps));
  return steps.map((s) => s.command);
};

test("each spelling sends the ordinary command it stands for", () => {
  n = 0;
  assert.deepEqual(commands("admin project create --local ESP32"), [{ type: "project.create", local: "ESP32" }]);
  assert.deepEqual(commands("admin project create --url git@github.com:me/x.git --base dev"), [{ type: "project.create", url: "git@github.com:me/x.git", baseBranch: "dev" }]);
  assert.deepEqual(commands("admin project archive notes"), [{ type: "project.archive", projectId: "9f1e2d3c-notes", archived: true }]);
  assert.deepEqual(commands("admin project unarchive 9f1e"), [{ type: "project.archive", projectId: "9f1e2d3c-notes", archived: false }]);
  assert.deepEqual(commands("admin project delete api"), [{ type: "project.delete", projectId: "9f77aaaa-api" }]);
  assert.deepEqual(commands("admin thread create Notes --title Groceries --text buy-milk"), [
    { type: "thread.create", projectId: "9f1e2d3c-notes", threadId: "id-1", sessionId: "id-2", title: "Groceries" },
    { type: "turn.send", threadId: "id-1", turnId: "id-3", text: "buy-milk" },
  ]);
  assert.equal((commands("admin thread create Notes --check-in 4h")[0] as { checkIn?: unknown }).checkIn, 4 * 3_600_000);
  assert.equal((commands("admin thread create Notes --check-in off")[0] as { checkIn?: unknown }).checkIn, null);
  n = 10;
  assert.deepEqual(commands("admin thread create Notes --agent opencode --model openrouter/qwen/qwen3-coder"), [
    { type: "thread.create", projectId: "9f1e2d3c-notes", threadId: "id-11", sessionId: "id-12", model: "openrouter/qwen/qwen3-coder", agent: "opencode" },
  ]);
  assert.deepEqual(commands("admin thread delete 4f21"), [{ type: "thread.delete", threadId: "4f21aaaa" }]);
  assert.deepEqual(commands("admin thread archive 4f22"), [{ type: "thread.archive", threadId: "4f22bbbb", archived: true }]);
  assert.deepEqual(commands("admin model opus --project api"), [{ type: "model.apply", scope: "project", projectId: "9f77aaaa-api", model: "opus" }]);
  assert.deepEqual(commands("admin model default --machine"), [{ type: "model.apply", scope: "machine", model: null }]);
  assert.deepEqual(commands("admin model sonnet --thread 4f21"), [{ type: "thread.setModel", threadId: "4f21aaaa", model: "sonnet" }]);
});

test("a secret's value comes from a variable or stdin, and never from the command line", () => {
  assert.deepEqual(commands("admin secret set STRIPE_KEY --project api --from-env MY_KEY", { env: { MY_KEY: "sk_1" } }), [
    { type: "project.setSecrets", projectId: "9f77aaaa-api", secrets: [{ key: "STRIPE_KEY", value: "sk_1" }] },
  ]);
  assert.deepEqual(commands("admin secret set PIN --thread 4f21 --stdin", { stdin: () => "1234\n" }), [
    { type: "thread.setSecrets", threadId: "4f21aaaa", secrets: [{ key: "PIN", value: "1234" }] },
  ]);
  assert.deepEqual(commands("admin secret unset PIN --thread 4f21"), [{ type: "thread.setSecrets", threadId: "4f21aaaa", secrets: [{ key: "PIN", value: null }] }]);
  assert.match(error("admin secret set PIN --project api sk_live"), /--from-env VAR or --stdin/);
  assert.match(error("admin secret set PIN --project api --from-env NOPE", { env: {} }), /NOPE is not set/);
  assert.match(error("admin secret set COVEY_THREAD_ID --project api --stdin", { stdin: () => "x" }), /belongs to covey/);
  // A machine secret is an extension's: it goes to the machine, and no session's environment.
  assert.deepEqual(commands("admin secret set PIN --machine --stdin", { stdin: () => "x" }), [{ type: "machine.setSecrets", secrets: [{ key: "PIN", value: "x" }] }]);
  assert.match(error("admin secret set PIN --machine --project api --stdin", { stdin: () => "x" }), /say where it goes/);
});

test("a name that names nothing, or two things, is a sentence", () => {
  const p = adminCommands({ kind: "project.delete", project: "nope" }, SNAP, ids);
  assert.ok("error" in p && /no project on this machine is called nope/.test(p.error));
  const t = adminCommands({ kind: "thread.delete", thread: "4f2" }, SNAP, ids);
  assert.ok("error" in t && /names 2 threads/.test(t.error));
  // The chat's own project is not a project the chat may act on.
  assert.ok("error" in findProject(SNAP, "covey"));
  assert.match(error("admin project create"), /one of --local <name> or --url <url>/);
  assert.match(error("admin project create --local x --base dev"), /a local project has none/);
  assert.match(error("admin model opus"), /--project P, --thread T or --machine/);
  assert.match(error("admin thread send 4f21"), /needs --text/);
  assert.match(error("admin wipe"), /does not know wipe/);
});

test("the project list leaves the chat out and says what each one is", () => {
  const lines = renderProjects(SNAP);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /9f1e2d3c {2}Notes {2}\(local, 2 live threads\)/);
  assert.match(lines[1]!, /9f77aaaa {2}api {2}\(github\.com\/me\/api, 0 live threads\)/);
});

test("the key and the thread go to the daemon at hello, and its refusal comes back whole", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const connect = async (): Promise<Rpc> => ({
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === "shell.snapshot") return SNAP;
      if (method === "admin.check") throw new Error("covey admin answers the covey chat only, and this thread (4f21aaaa) is an ordinary thread");
      return {};
    },
    close: () => {},
  }) as unknown as Rpc;
  const out = await runAdmin({ kind: "project.archive", project: "notes", archived: true }, { threadId: "4f21aaaa", port: 3790, adminKey: undefined }, connect);
  assert.equal(out.ok, false);
  assert.match(out.lines[0]!, /ordinary thread/);
  assert.deepEqual(calls[0], ["hello", { protocolVersion: 1, client: "covey chat", threadId: "4f21aaaa" }]);

  calls.length = 0;
  const ok = await runAdmin({ kind: "project.archive", project: "notes", archived: true }, { threadId: "c", port: 3790, adminKey: "k" }, async () => ({
    call: async (method: string, params: Record<string, unknown>) => { calls.push([method, params]); return method === "shell.snapshot" ? SNAP : {}; },
    close: () => {},
  }) as unknown as Rpc);
  assert.equal(ok.ok, true);
  assert.equal(calls[0]![1]!.adminKey, "k");
  assert.deepEqual(ok.lines, ["archived the project Notes"]);
});

/**
 * A fleet of fakes: this machine (`here`, the chat's) and the peers it knows of.
 * Each records what it was asked, so a test reads which machine did what.
 */
function fakeFleet(peers: { name: string; calls?: string; fleet?: string | null; machineId?: string; snap?: AdminSnapshot; asleep?: boolean; web?: boolean }[], o: { deny?: boolean; record?: boolean; reach?: AdminReach } = {}) {
  // The real daemon puts its whole MachineInfo record in the snapshot (#292).
  const snapOf = (name: string, snap: AdminSnapshot) => (o.record ? { ...snap, machine: { name, machineId: `m-${name}` } } : snap);
  const calls: [string, string, unknown][] = [];
  const rpcFor = (who: string, answer: (m: string, p: unknown) => unknown): Rpc => ({
    call: async (m: string, p: unknown) => { calls.push([who, m, p]); return answer(m, p); },
    close: () => {},
  }) as unknown as Rpc;
  const here = rpcFor("here", (m) => {
    if (m === "hello") return { name: "desk", machineId: "m-desk", settings: { fleet: null } };
    if (m === "machine.access") return { peers: peers.map((p) => ({ name: p.name, url: `ws://${p.name}:3790`, token: "tok", ...(p.machineId ? { machineId: p.machineId } : {}) })) };
    if (m === "shell.snapshot") return snapOf("desk", SNAP);
    if (m === "admin.check" && o.reach) return { ok: true, ...o.reach };
    if (m === "admin.ask" && o.deny) throw new Error("the reader said no");
    return { ok: true };
  });
  const connect = async (url: string): Promise<Rpc> => {
    if (url.startsWith("ws://127.0.0.1")) return here;
    const peer = peers.find((p) => url.startsWith(`ws://${p.name}:`))!;
    assert.match(url, /token=tok/);
    if (peer.asleep) return new Promise(() => {});
    return rpcFor(peer.name, (m) => {
      if (m === "hello") return { name: peer.calls ?? peer.name, machineId: peer.machineId ?? `m-${peer.name}`, settings: { fleet: peer.fleet ?? null, ...(peer.web ? { webEnabled: true } : {}) } };
      if (m === "shell.snapshot") return snapOf(peer.name, peer.snap ?? SNAP);
      return { ok: true };
    });
  };
  return { calls, connect };
}

const CHAT_ENV = { threadId: "c", port: 3790, adminKey: "k" };

test("a line names the machine once, by its name (#292)", async () => {
  const f = fakeFleet([{ name: "pi" }], { record: true });
  const say = async (line: string) => {
    const out = await runAdmin(request(line) as AdminVerb, CHAT_ENV, f.connect);
    assert.equal(out.ok, true, out.lines.join("\n"));
    return out.lines.join("\n");
  };
  assert.equal(await say("admin model opus --machine"), "put opus on this machine");
  assert.equal(await say("admin model opus --machine --on pi"), "put opus on pi");
  assert.equal(await say("admin decisions off"), "cleared the decision model on this machine");
  assert.equal(await say("admin decisions off --on pi"), "cleared the decision model on pi");
  assert.equal(await say("admin model opus --project notes --on pi"), "put opus on Notes on pi");
  assert.equal(await say("admin model opus --thread 4f21 --on pi"), "put opus on the thread 4f21aaaa on pi");
  for (const line of ["admin project archive nothing-here", "admin --on pi project archive nothing-here", "admin thread archive ffff"]) {
    const out = await runAdmin(request(line) as AdminVerb, CHAT_ENV, f.connect);
    assert.equal(out.ok, false);
    assert.doesNotMatch(out.lines.join("\n"), /object Object/, line);
  }
  const missing = await runAdmin(request("admin --on pi project archive nothing-here") as AdminVerb, CHAT_ENV, f.connect);
  assert.match(missing.lines[0]!, /no project on pi is called nothing-here\. Run `covey admin --on pi projects`/);
});

test("--on is read off any verb but the machine list", () => {
  assert.deepEqual(request("admin --on box projects"), { kind: "projects", on: "box" });
  assert.deepEqual(request("admin thread archive 4f22 --on box"), { kind: "thread.archive", thread: "4f22", archived: true, on: "box" });
  assert.deepEqual(request("admin machines"), { kind: "machines" });
  assert.match(error("admin machines --on box"), /takes no --on/);
  assert.match(error("admin projects --on"), /--on needs a value/);
});

test("--on sends the command to that machine, after the tier is asked here", async () => {
  const f = fakeFleet([{ name: "box" }]);
  n = 0;
  const out = await runAdmin({ kind: "thread.create", project: "notes", text: "hi", on: "box" }, CHAT_ENV, f.connect);
  assert.equal(out.ok, true, out.lines.join("\n"));
  assert.match(out.lines[0]!, /made the thread .* in Notes, and sent it its first message on box/);
  const order = f.calls.map(([who, m]) => `${who}:${m}`);
  assert.ok(order.indexOf("here:admin.check") < order.indexOf("box:hello"), order.join(" "));
  const sent = f.calls.filter(([who, m]) => who === "box" && m === "command").map(([, , p]) => p as Command & { commandId: string });
  assert.deepEqual(sent.map((c) => c.type), ["thread.create", "turn.send"]);
  // The chat supervises it from this machine (#306): the daemon there sends its questions here.
  assert.deepEqual((sent[0] as { origin?: unknown }).origin, { by: "user", client: "covey chat", remoteParent: { machineId: "m-desk", threadId: "c" } });
  assert.match(out.lines[1]!, /box keeps no link back to this chat, so the thread asks the reader itself/, "the fake there kept no link");
  assert.ok(sent.every((c) => typeof c.commandId === "string"));
  assert.ok(!f.calls.some(([who, m]) => who === "here" && m === "admin.command"), "nothing ran on the chat's machine");
});

test("a delete on another machine is asked here, in words that name it, and goes only on a yes", async () => {
  const f = fakeFleet([{ name: "box" }]);
  const out = await runAdmin({ kind: "thread.delete", thread: "4f21", on: "box" }, CHAT_ENV, f.connect);
  assert.equal(out.ok, true, out.lines.join("\n"));
  const ask = f.calls.find(([who, m]) => who === "here" && m === "admin.ask")!;
  assert.equal((ask[2] as { summary: string }).summary, "Delete the thread \"shopping\" of Notes on box, with its transcript and worktree");
  const order = f.calls.map(([who, m]) => `${who}:${m}`);
  assert.ok(order.indexOf("here:admin.ask") < order.indexOf("box:command"));

  const no = fakeFleet([{ name: "box" }], { deny: true });
  const refused = await runAdmin({ kind: "thread.delete", thread: "4f21", on: "box" }, CHAT_ENV, no.connect);
  assert.equal(refused.ok, false);
  assert.match(refused.lines[0]!, /said no/);
  assert.ok(!no.calls.some(([who, m]) => who === "box" && m === "command"), "nothing was deleted on box");
});

test("--on reaches only this fleet, and names what it could not reach", async () => {
  const f = fakeFleet([{ name: "box" }, { name: "work", fleet: "work" }, { name: "pi", asleep: true }]);
  const other = await runAdmin({ kind: "projects", on: "work" }, CHAT_ENV, f.connect, 50);
  assert.equal(other.ok, false);
  assert.match(other.lines[0]!, /no machine of this fleet is called work. The fleet is desk, box, and pi did not answer/);
  const asleep = await runAdmin({ kind: "projects", on: "PI" }, CHAT_ENV, f.connect, 50);
  assert.match(asleep.lines[0]!, /^pi did not answer: no answer in 0.05s. Nothing was changed there/);
  const self = await runAdmin({ kind: "projects", on: "desk" }, CHAT_ENV, f.connect, 50);
  assert.equal(self.ok, true);

  const list = await runAdmin({ kind: "machines" }, CHAT_ENV, f.connect, 50);
  assert.deepEqual(list.lines, [
    "  desk  (this machine, where the chat runs)",
    "  box",
    "  pi  did not answer: no answer in 0.05s",
    NO_WEB,
    "act on one with covey admin --on <machine> …",
  ]);
});

test("the machine list says which machine serves the web client (#320)", async () => {
  const f = fakeFleet([{ name: "box", web: true }, { name: "pi" }]);
  const list = await runAdmin({ kind: "machines" }, CHAT_ENV, f.connect, 50);
  assert.deepEqual(list.lines, [
    "  desk  (this machine, where the chat runs)",
    `  box${SERVES_WEB}`,
    "  pi",
    "act on one with covey admin --on <machine> …",
  ]);
});

test("an ordinary thread is refused before --on dials anything", async () => {
  const f = fakeFleet([{ name: "box" }]);
  const connect = async (url: string) => {
    const rpc = await f.connect(url);
    return { call: async (m: string, p: unknown) => { if (m === "admin.check") throw new Error("this thread (4f21aaaa) is an ordinary thread"); return rpc.call(m, p); }, close: () => {} } as unknown as Rpc;
  };
  const out = await runAdmin({ kind: "thread.archive", thread: "4f21", archived: true, on: "box" }, { threadId: "4f21aaaa", port: 3790, adminKey: undefined }, connect);
  assert.equal(out.ok, false);
  assert.ok(!f.calls.some(([who]) => who === "box"));
});

test("--on finds a machine by its saved name or its own, and never dials this machine", async () => {
  const f = fakeFleet([{ name: "box", calls: "box-linux" }, { name: "desk-tailnet", machineId: "m-desk", asleep: true }]);
  const saved = await runAdmin({ kind: "projects", on: "box" }, CHAT_ENV, f.connect, 50);
  assert.equal(saved.ok, true, saved.lines.join("\n"));
  const own = await runAdmin({ kind: "projects", on: "box-linux" }, CHAT_ENV, f.connect, 50);
  assert.equal(own.ok, true, own.lines.join("\n"));
  const list = await runAdmin({ kind: "machines" }, CHAT_ENV, f.connect, 50);
  assert.deepEqual(list.lines.slice(0, 2), ["  desk  (this machine, where the chat runs)", "  box-linux"]);
  assert.ok(!f.calls.some(([who]) => who === "desk-tailnet"));
  assert.equal(list.lines.length, 4, "this machine is not listed again as one that did not answer");
});

const BOX_SNAP: AdminSnapshot = {
  projects: [{ id: "b-notes", title: "Notes", kind: "local", localId: "notes", repositoryIdentity: null, archivedAt: "2026-11-10T00:00:00Z" } as unknown as Project],
  threads: [],
};

function moveFleet(o: { deny?: boolean; snap?: AdminSnapshot; threads?: Thread[] } = {}) {
  const snap: AdminSnapshot = { ...SNAP, threads: o.threads ?? SNAP.threads };
  const f = fakeFleet([{ name: "box", snap: o.snap ?? BOX_SNAP }], { deny: o.deny });
  const connect = async (url: string): Promise<Rpc> => {
    const rpc = await f.connect(url);
    return { call: async (m: string, p: unknown) => {
      if (m === "shell.snapshot" && url.startsWith("ws://127.0.0.1")) { f.calls.push(["here", m, p]); return snap; }
      if (m === "thread.export") { f.calls.push([url.startsWith("ws://127") ? "here" : "box", m, p]); return { version: 1 }; }
      if (m === "thread.import") { f.calls.push(["box", m, p]); return { threadId: "newthread1", projectId: "b-notes" }; }
      return rpc.call(m, p);
    }, close: () => {} } as unknown as Rpc;
  };
  return { ...f, connect };
}

test("thread move reads the destination, and --to is refused anywhere else", () => {
  assert.deepEqual(request("admin thread move 4f21 --to box --project Notes"), { kind: "thread.move", thread: "4f21", to: "box", project: "Notes" });
  assert.deepEqual(request("admin --on pi project copy notes --to box"), { kind: "project.copy", project: "notes", to: "box", on: "pi" });
  assert.match(error("admin thread move 4f21"), /needs --to/);
  assert.match(error("admin thread archive 4f21 --to box"), /--to belongs to/);
});

test("a move asks the reader, brings the project back, then exports, imports and marks", async () => {
  const f = moveFleet();
  const out = await runAdmin({ kind: "thread.move", thread: "4f21", to: "box" }, CHAT_ENV, f.connect);
  assert.equal(out.ok, true, out.lines.join("\n"));
  const order = f.calls.map(([who, m]) => `${who}:${m}`).filter((x) => /ask|command|export|import|markMoved/.test(x));
  assert.deepEqual(order, ["here:admin.ask", "box:command", "here:thread.export", "box:thread.import", "here:thread.markMoved"]);
  const ask = f.calls.find(([, m]) => m === "admin.ask")![2] as { summary: string };
  assert.match(ask.summary, /Move the thread "shopping" from desk to box, into the project Notes \(which is archived/);
  assert.deepEqual(f.calls.find(([who, m]) => who === "box" && m === "command")![2], { type: "project.archive", projectId: "b-notes", archived: false, commandId: (f.calls.find(([who, m]) => who === "box" && m === "command")![2] as { commandId: string }).commandId });
  assert.equal((f.calls.find(([, m]) => m === "thread.import")![2] as { projectId: string }).projectId, "b-notes");
  assert.deepEqual(f.calls.find(([, m]) => m === "thread.markMoved")![2], { threadId: "4f21aaaa", machineId: "m-box", newThreadId: "newthread1" });
});

test("a move the reader refuses, and a busy thread, change nothing", async () => {
  const no = moveFleet({ deny: true });
  const refused = await runAdmin({ kind: "thread.move", thread: "4f21", to: "box" }, CHAT_ENV, no.connect);
  assert.equal(refused.ok, false);
  assert.ok(!no.calls.some(([, m]) => /export|import|markMoved|command/.test(m)), "nothing was sent");

  const busy = moveFleet({ threads: [{ ...SNAP.threads[0]!, status: "running" } as Thread] });
  const out = await runAdmin({ kind: "thread.move", thread: "4f21", to: "box" }, CHAT_ENV, busy.connect);
  assert.equal(out.ok, false);
  assert.match(out.lines[0]!, /is busy/);
  assert.ok(!busy.calls.some(([, m]) => /admin.ask|export/.test(m)), "the reader is not asked about a move that cannot happen");
});

test("a project is copied to a machine that lacks it, and never to one that has it", async () => {
  const f = moveFleet({ snap: { projects: [], threads: [] } });
  const out = await runAdmin({ kind: "project.copy", project: "notes", to: "box" }, CHAT_ENV, f.connect);
  assert.equal(out.ok, true, out.lines.join("\n"));
  const sent = f.calls.find(([who, m]) => who === "box" && m === "command")![2] as { type: string; local: string };
  assert.deepEqual([sent.type, sent.local], ["project.create", "notes"]);
  assert.ok(!f.calls.some(([, m]) => m === "admin.ask"), "nothing leaves the source, so nobody is asked");

  const has = await runAdmin({ kind: "project.copy", project: "notes", to: "box" }, CHAT_ENV, moveFleet().connect);
  assert.equal(has.ok, false);
  assert.match(has.lines[0]!, /box already holds Notes/);
});

test("a project copy never sends a credential: a URL with a token is rebuilt from the repository's name", async () => {
  assert.equal(cleanRemote({ remoteUrl: "git@github.com:me/api.git", repositoryIdentity: "github.com/me/api" }), "git@github.com:me/api.git");
  assert.equal(cleanRemote({ remoteUrl: "https://github.com/me/api.git", repositoryIdentity: "github.com/me/api" }), "https://github.com/me/api.git");
  assert.equal(cleanRemote({ remoteUrl: "https://ghp_SECRET@github.com/me/api.git", repositoryIdentity: "github.com/me/api" }), "https://github.com/me/api.git");
  assert.equal(cleanRemote({ remoteUrl: "https://me:hunter2@github.com/me/api.git", repositoryIdentity: "github.com/me/api" }), "https://github.com/me/api.git");
  assert.equal(cleanRemote({ remoteUrl: "ssh://me:hunter2@github.com/me/api.git", repositoryIdentity: "github.com/me/api" }), "https://github.com/me/api.git");
  assert.equal(cleanRemote({ remoteUrl: "https://ghp_SECRET@box/me/api.git", repositoryIdentity: null }), null);

  const withToken = { id: "b-api", title: "api", kind: "clone", repositoryIdentity: "github.com/me/api", remoteUrl: "https://ghp_SECRET@github.com/me/api.git" } as unknown as Project;
  const f = fakeFleet([{ name: "box", snap: { projects: [], threads: [] } }]);
  const connect = async (url: string): Promise<Rpc> => {
    const rpc = await f.connect(url);
    return { call: async (m: string, p: unknown) => (m === "shell.snapshot" && url.startsWith("ws://127.0.0.1") ? { projects: [withToken], threads: [] } : rpc.call(m, p)), close: () => {} } as unknown as Rpc;
  };
  const out = await runAdmin({ kind: "project.copy", project: "api", to: "box" }, CHAT_ENV, connect);
  assert.equal(out.ok, true, out.lines.join("\n"));
  const sent = f.calls.find(([who, m]) => who === "box" && m === "command")![2] as { url: string };
  assert.equal(sent.url, "https://github.com/me/api.git");
  assert.ok(!JSON.stringify(f.calls).includes("ghp_SECRET"), "the token went nowhere");

  const bare = { ...withToken, repositoryIdentity: null } as Project;
  const refuse = await runAdmin({ kind: "project.copy", project: "api", to: "box" }, CHAT_ENV, async (url) => {
    const rpc = await f.connect(url);
    return { call: async (m: string, p: unknown) => (m === "shell.snapshot" && url.startsWith("ws://127.0.0.1") ? { projects: [bare], threads: [] } : rpc.call(m, p)), close: () => {} } as unknown as Rpc;
  });
  assert.equal(refuse.ok, false);
  assert.match(refuse.lines[0]!, /never sends one across machines/);
});

test("a move that fails after the project came back says what it already did", async () => {
  const f = moveFleet();
  const connect = async (url: string): Promise<Rpc> => {
    const rpc = await f.connect(url);
    return { call: async (m: string, p: unknown) => { if (m === "thread.import") throw new Error("clone failed"); return rpc.call(m, p); }, close: () => {} } as unknown as Rpc;
  };
  const out = await runAdmin({ kind: "thread.move", thread: "4f21", to: "box" }, CHAT_ENV, connect);
  assert.equal(out.ok, false);
  assert.match(out.lines[0]!, /clone failed\. box brought the project Notes back from the archive, and it stays out of it/);
});

test("covey admin decisions sends machine.settings with the decisions field alone", () => {
  assert.deepEqual(commands("admin decisions --provider typesafe --base-url https://api.typesafe.ai --model jev-latest --secret JEV_API_KEY"), [
    { type: "machine.settings", decisions: { provider: "typesafe", baseUrl: "https://api.typesafe.ai", model: "jev-latest", secret: "JEV_API_KEY" } },
  ]);
  assert.deepEqual(commands("admin decisions off"), [{ type: "machine.settings", decisions: null }]);
  assert.deepEqual(commands("admin decisions --threshold 0.8"), [{ type: "machine.settings", decisions: { threshold: 0.8 } }]);
  assert.deepEqual(commands("admin decisions --threshold default"), [{ type: "machine.settings", decisions: { threshold: null } }]);
});

test("covey admin decisions refuses a wrong word by name", () => {
  for (const line of ["admin decisions", "admin decisions --provider nope", "admin decisions --behind on", "admin decisions --secret PATH", "admin decisions --threshold 0.4", "admin decisions --threshold 1.2", "admin decisions --threshold high"]) {
    assert.ok(error(line).length > 0, line);
  }
});

test("--on thread create says when the chat supervises the new thread (#306)", async () => {
  const kept: Thread[] = [];
  const snap = { ...SNAP, get threads() { return [...SNAP.threads, ...kept]; } } as AdminSnapshot;
  const f = fakeFleet([{ name: "box", snap }]);
  const connect = async (url: string): Promise<Rpc> => {
    const rpc = await f.connect(url);
    return { ...rpc, call: async (m: string, p: unknown) => {
      const c = p as { type?: string; threadId?: string; origin?: Thread["origin"] };
      if (url.startsWith("ws://box") && m === "command" && c.type === "thread.create") kept.push({ ...SNAP.threads[0]!, id: c.threadId!, origin: c.origin });
      return rpc.call(m, p);
    } } as Rpc;
  };
  const out = await runAdmin({ kind: "thread.create", project: "notes", on: "box" }, CHAT_ENV, connect);
  assert.equal(out.ok, true, out.lines.join("\n"));
  assert.match(out.lines[1]!, /^you supervise it: its questions and approvals come to this conversation/);
});

test("the covey chat reaches a machine of any fleet, and supervises what it makes there", async () => {
  const f = fakeFleet([{ name: "box" }, { name: "laptop", fleet: "work" }], { reach: { level: "covey" } });
  const list = await runAdmin({ kind: "machines" }, CHAT_ENV, f.connect, 50);
  assert.deepEqual(list.lines.slice(0, 3), ["  desk  (this machine, where the chat runs)", "  box", "  laptop  (fleet work)"]);
  const made = await runAdmin(request("admin thread create notes --on laptop") as AdminVerb, CHAT_ENV, f.connect, 50);
  assert.equal(made.ok, true, made.lines.join("\n"));
  const sent = f.calls.find(([who, m]) => who === "laptop" && m === "command")![2] as { origin: { remoteParent: unknown } };
  assert.deepEqual(sent.origin.remoteParent, { machineId: "m-desk", threadId: "c", everyFleet: true });
  // A fleet chat keeps to its fleet.
  const fleet = fakeFleet([{ name: "box" }, { name: "laptop", fleet: "work" }], { reach: { level: "fleet" } });
  const no = await runAdmin({ kind: "projects", on: "laptop" }, CHAT_ENV, fleet.connect, 50);
  assert.match(no.lines[0]!, /no machine of this fleet is called laptop/);
});

test("a project chat sees its own project alone, here and on another machine, and is refused the rest by name", async () => {
  const reach: AdminReach = { level: "project", projectId: "9f1e2d3c-notes", title: "Notes", pool: "local:notes" };
  const f = fakeFleet([{ name: "box" }, { name: "pi", snap: { projects: [SNAP.projects[2]!], threads: [] } }], { reach });
  const run = async (line: string) => runAdmin(request(line, { env: { V: "x" } }) as AdminVerb, CHAT_ENV, f.connect, 50);
  for (const line of ["admin projects", "admin --on box projects"]) {
    const out = await run(line);
    assert.equal(out.lines.length, 1, line);
    assert.match(out.lines[0]!, /Notes/);
  }
  assert.equal((await run("admin thread archive 4f21 --on box")).ok, true);
  assert.match((await run("admin project archive api --on box")).lines[0]!, /no project on box is called api/);
  assert.match((await run("admin thread move 4f21 --to pi")).lines[0]!, /pi does not hold Notes. Copy the project there first/);
  for (const line of ["admin project create --local x --on box", "admin project delete notes --on box", "admin model opus --machine --on box", "admin secret set PIN --machine --from-env V", "admin decisions off", "admin token rotate", "admin extension list"]) {
    const before = f.calls.length;
    const out = await run(line);
    assert.equal(out.ok, false, line);
    assert.match(out.lines[0]!, /this is the chat of the project Notes/, line);
    assert.ok(f.calls.slice(before).every(([who, m]) => who === "here" && (m === "hello" || m === "admin.check")), `${line} sent nothing`);
  }
});

test("a name two fleets share means the chat's own fleet, and is refused when neither machine is in it", async () => {
  const reach: AdminReach = { level: "covey" };
  const on = async (peers: Parameters<typeof fakeFleet>[0], name = "box") => {
    const f = fakeFleet(peers, { reach });
    const out = await runAdmin({ kind: "projects", on: name }, CHAT_ENV, f.connect, 50);
    return { out, asked: f.calls.filter(([, m]) => m === "shell.snapshot").map(([who]) => who) };
  };
  const work = { name: "box-w", calls: "box", fleet: "work", machineId: "m-w" };
  const home = { name: "box-h", calls: "box", fleet: "home", machineId: "m-h" };
  assert.deepEqual((await on([work, { name: "box" }])).asked, ["box"], "its own fleet wins, whatever the order");
  const two = await on([work, home]);
  assert.match(two.out.lines[0]!, /more than one machine is called box: m-w in the fleet work, m-h in the fleet home. Name one by its id/);
  assert.deepEqual(two.asked, []);
  assert.deepEqual((await on([work, home], "m-h")).asked, ["box-h"], "the id is the way to name one");
  // One that sleeps may be the machine the reader means.
  assert.match((await on([work, { name: "box", asleep: true }])).out.lines[0]!, /and one that did not answer/);
  assert.deepEqual((await on([work])).asked, ["box-w"]);
});

test("a project delete on another machine names the chat that goes with it", async () => {
  const notes = SNAP.projects[1]!;
  const snap = { ...SNAP, projects: [...SNAP.projects, { ...notes, id: "talk", localId: `.covey-project-${notes.id}`, chatOf: notes.id }] };
  const f = fakeFleet([{ name: "box", snap }]);
  await runAdmin(request("admin project delete notes --on box") as AdminVerb, CHAT_ENV, f.connect, 50);
  const ask = f.calls.find(([, m]) => m === "admin.ask")![2] as { summary: string };
  assert.match(ask.summary, /and its project chat on box/);
});
