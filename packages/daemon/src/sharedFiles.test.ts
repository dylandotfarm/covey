/**
 * The shared folders, and the sync between machines over the real folders of
 * each: two databases and two directories, with `syncShared` between them.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { syncShared, type SharedEnd } from "@covey/client";
import { MAX_SHARED_FILE_BYTES, type MachineInfo, type SharedRef } from "@covey/protocol";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import { SharedFiles, sharedPathError } from "./sharedFiles.js";
import { sharedNote } from "./plugin.js";

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function machine(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "covey-shared-"));
  dirs.push(dir);
  const db = new Db(join(dir, "data"));
  const shared = new SharedFiles(db, join(dir, "shared"), () => null);
  const root = shared.folder({ scope: "covey" }).path;
  const end: SharedEnd = {
    machineId: name, name, ref: { scope: "covey" },
    call: async (method, params) => {
      const p = JSON.parse(JSON.stringify(params)) as SharedRef & { peer: string; path: string; bytes: string | null; executable?: boolean; expect: string | null; agreed: Record<string, string>; state: string };
      switch (method) {
        case "shared.manifest": return shared.manifest(p, p.peer);
        case "shared.read": return shared.read(p, p.path);
        case "shared.write": return shared.write(p, p);
        case "shared.agree": return shared.agree(p, p.peer, p.agreed, p.state);
        default: throw new Error(`unknown method ${method}`);
      }
    },
  };
  return {
    db, shared, root, end,
    put: (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); },
    text: (path: string) => readFileSync(join(root, path), "utf8"),
    has: (path: string) => existsSync(join(root, path)),
    drop: (path: string) => rmSync(join(root, path), { recursive: true }),
  };
}

test("a file, an edit and a delete all reach the other machine", async () => {
  const a = machine("a"), b = machine("b");
  a.put("net/hosts.md", "box is 10.0.0.2");
  a.put("run.sh", "#!/bin/sh\n");
  chmodSync(join(a.root, "run.sh"), 0o755);
  b.put("b.md", "from b");
  const first = await syncShared(a.end, b.end);
  assert.deepEqual([first.sent.sort(), first.taken, first.failed], [["net/hosts.md", "run.sh"], ["b.md"], []]);
  assert.equal(b.text("net/hosts.md"), "box is 10.0.0.2");
  assert.ok(statSync(join(b.root, "run.sh")).mode & 0o100, "a script stays a script");

  // The other machine runs the next sync, and it knows the same history.
  b.put("net/hosts.md", "box is 10.0.0.3");
  b.drop("b.md");
  const second = await syncShared(b.end, a.end);
  assert.deepEqual([second.sent, second.deletedThere, second.conflicts], [["net/hosts.md"], ["b.md"], []]);
  assert.equal(a.text("net/hosts.md"), "box is 10.0.0.3");
  assert.equal(a.has("b.md"), false);

  a.drop("net");
  await syncShared(a.end, b.end);
  assert.equal(b.has("net"), false, "an empty directory goes with its last file");
  assert.deepEqual(readdirSync(b.root), [".covey-folder", "run.sh"], "and no part file is left");
});

test("two edits of one file keep both versions on both machines", async () => {
  const a = machine("a"), b = machine("b");
  a.put("n.md", "one");
  await syncShared(a.end, b.end);
  a.put("n.md", "from a");
  b.put("n.md", "from b");
  const r = await syncShared(a.end, b.end);
  assert.deepEqual(r.conflicts, [{ path: "n.md", copy: "n.from-b.md" }]);
  for (const m of [a, b]) assert.deepEqual([m.text("n.md"), m.text("n.from-b.md")], ["from a", "from b"]);
  const again = await syncShared(b.end, a.end);
  assert.deepEqual([again.sent, again.taken, again.conflicts], [[], [], []], "the next sync has nothing to do");
});

test("a folder that is gone is filled again, and never empties the other machine", async () => {
  const a = machine("a"), b = machine("b");
  a.put("n.md", "one");
  await syncShared(a.end, b.end);
  rmSync(b.root, { recursive: true });
  await syncShared(b.end, a.end);
  assert.deepEqual([a.text("n.md"), b.text("n.md")], ["one", "one"]);
});

test("a folder that something else made again deletes nothing on the other machine", async () => {
  const a = machine("a"), b = machine("b");
  a.put("n.md", "one");
  a.put("m.md", "two");
  await syncShared(a.end, b.end);
  rmSync(a.root, { recursive: true });
  a.put("new.md", "three"); // `mkdir -p` and a write, before covey looks again
  const r = await syncShared(a.end, b.end);
  assert.deepEqual([r.deletedThere, r.taken.sort(), r.sent], [[], ["m.md", "n.md"], ["new.md"]]);
  for (const m of [a, b]) assert.deepEqual(readdirSync(m.root).sort(), [".covey-folder", "m.md", "n.md", "new.md"]);
  assert.notEqual(a.text(".covey-folder"), b.text(".covey-folder"), "the mark stays on its machine");
  // With the folder still there, deleting what is in it is a delete.
  a.drop("n.md");
  assert.deepEqual((await syncShared(a.end, b.end)).deletedThere, ["n.md"]);
});

test("a folder made again in the middle of a sync keeps no record", async () => {
  const a = machine("a"), b = machine("b");
  a.put("n.md", "one");
  const slow: SharedEnd = { ...a.end, call: async (method, params) => {
    if (method === "shared.agree") { rmSync(a.root, { recursive: true }); mkdirSync(a.root); }
    return a.end.call(method, params);
  } };
  const r = await syncShared(slow, b.end);
  assert.match(r.unrecorded!, /made again/);
  assert.deepEqual(r.sent, ["n.md"], "what the sync did is still said");
  assert.deepEqual((await syncShared(a.end, b.end)).deletedThere, []);
  assert.equal(b.text("n.md"), "one");
});

test("a git repository is left out whole, and one at the root stops the sync", async () => {
  const a = machine("a"), b = machine("b");
  a.put("repo/x.c", "x");
  a.put("n.md", "one");
  await syncShared(a.end, b.end);
  a.put("repo/.git/HEAD", "ref");
  a.put("tree/.git", "gitdir: /elsewhere"); // a worktree has a file and not a directory
  a.put("tree/y.c", "y");
  a.drop("repo/x.c");
  const r = await syncShared(a.end, b.end);
  assert.deepEqual([r.sent, r.deletedThere, r.skipped.map((s) => s.path)], [[], [], ["repo on a", "tree on a"]]);
  assert.deepEqual([b.has("repo/x.c"), b.has("tree")], [true, false]);
  a.put(".git/HEAD", "ref");
  await assert.rejects(syncShared(a.end, b.end), /is itself a git repository/);
  assert.equal(b.text("n.md"), "one");
});

test("a file over the cap and a link stay where they are, and are named", async () => {
  const a = machine("a"), b = machine("b");
  a.put("n.md", "one");
  await syncShared(a.end, b.end);
  truncateSync(join(a.root, "n.md"), MAX_SHARED_FILE_BYTES + 1);
  symlinkSync("/etc", join(a.root, "etc"));
  const r = await syncShared(a.end, b.end);
  assert.deepEqual(r.skipped.map((s) => s.path), ["etc on a", "n.md on a"]);
  assert.equal(b.text("n.md"), "one", "a file that grew over the cap is not a deleted file");
});

test("a write never replaces an edit that the caller did not read, and never leaves the folder", () => {
  const a = machine("a");
  const bytes = Buffer.from("x").toString("base64");
  const ref = { scope: "covey" } as const;
  a.put("n.md", "one");
  symlinkSync(tmpdir(), join(a.root, "out"));
  assert.throws(() => a.shared.write(ref, { path: "n.md", bytes, expect: null }), /changed while covey copied it/);
  assert.throws(() => a.shared.write(ref, { path: "out/x", bytes, expect: null }), /goes through a link/);
  assert.throws(() => a.shared.read(ref, "out/x"), /goes through a link/);
  assert.throws(() => a.shared.write(ref, { path: "n.md/x", bytes, expect: null }), /is a file on this machine/);
  for (const path of ["", "/etc/passwd", "../x", "a/../../x", "a//b", "a\\b", "a\0b", ".git/config"]) assert.ok(sharedPathError(path), path);
  assert.equal(sharedPathError("a/b c.md"), null);
  assert.equal(a.text("n.md"), "one");
});

test("two fleets never share a folder, and no name leaves the root", () => {
  const a = machine("a");
  let fleet: string | null = "a b";
  const s = new SharedFiles(a.db, join(a.root, "root"), () => fleet);
  const path = (f: string | null) => { fleet = f; return s.folder({ scope: "fleet" }).path; };
  assert.equal(new Set([path("a b"), path("a-b"), path("a/b"), path(null), path("..")]).size, 5);
  assert.equal(path("Work"), path("work"), "a fleet is one fleet whatever its case");
  for (const f of ["..", "a/b", "."]) assert.equal(dirname(path(f)), join(a.root, "root", "fleets"));
});

test("a session gets the folders of its own project, in its environment and in its note", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covey-shared-"));
  dirs.push(dir);
  const info: MachineInfo = {
    machineId: "m1", name: "test", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0.0.1", protocolVersion: 1,
    capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
    settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null }, projectsDir: join(dir, "projects"),
  };
  let options: { env?: Record<string, string | undefined>; settings?: unknown; additionalDirectories?: unknown; systemPrompt?: unknown } = {};
  const engine = new Engine(new Db(join(dir, "data")), info, {
    plugins: ["/p"], sharedDir: join(dir, "shared"),
    spawn: (args) => { options = args.options as typeof options; throw new Error("stop here"); },
  });
  await engine.dispatch({ type: "project.create", local: "notes", commandId: randomUUID() });
  const projectId = engine.shellSnapshot().projects[0]!.id;
  await engine.dispatch({ type: "thread.create", threadId: "t1", projectId, title: "x", sessionId: "s1", commandId: randomUUID() } as Parameters<Engine["dispatch"]>[0]);
  await engine.dispatch({ type: "turn.send", threadId: "t1", turnId: "u1", text: "hi", commandId: randomUUID() } as Parameters<Engine["dispatch"]>[0]).catch(() => {});
  const paths = { project: join(dir, "shared", "projects", projectId), fleet: join(dir, "shared", "fleets", "covey"), covey: join(dir, "shared", "covey") };
  assert.deepEqual([options.env?.COVEY_FILES_PROJECT, options.env?.COVEY_FILES_FLEET, options.env?.COVEY_FILES_COVEY], Object.values(paths));
  assert.deepEqual(options.settings, { permissions: { additionalDirectories: Object.values(paths) } });
  // The option of that name loads the skills under each directory, so a file
  // that one thread wrote would become a skill of every other thread.
  assert.equal(options.additionalDirectories, undefined);
  for (const p of Object.values(paths)) assert.ok(existsSync(p) && JSON.stringify(options.systemPrompt).includes(p), p);
  engine.shutdown?.();
});

test("the chat about a project shares the folder of that project", () => {
  const a = machine("a");
  const project = (id: string, chatOf?: string) => ({ id, title: id, workspaceRoot: a.root, repositoryIdentity: null, kind: "local", localId: id, ...(chatOf ? { chatOf } : {}), defaultModel: null, createdAt: "", updatedAt: "" }) as Parameters<Db["putProject"]>[0];
  a.db.putProject(project("p1"));
  a.db.putProject(project("c1", "p1"));
  const [of, chat] = ["p1", "c1"].map((projectId) => a.shared.folder({ scope: "project", projectId }));
  assert.deepEqual(chat, of, "with the id of the project, which a sync looks for on the other machines");
});

test("the note names the sync and keeps secrets out", () => {
  const note = sharedNote([{ scope: "fleet", name: "work", path: "/s/f", files: 0 }]);
  assert.match(note, /`\/s\/f`/);
  assert.match(note, /covey files sync/);
  assert.match(note, /Never write a password/);
});
