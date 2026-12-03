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
import type { Project, Thread } from "@covey/protocol";
import { adminCommands, findProject, parseAdminArgs, renderProjects, runAdmin, type AdminRequest, type AdminSnapshot } from "./admin.js";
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
  const steps = adminCommands(request(line, io) as Exclude<AdminRequest, { kind: "projects" }>, SNAP, ids);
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
  assert.match(error("admin secret set PIN --machine --stdin", { stdin: () => "x" }), /--project P or --thread T/);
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
