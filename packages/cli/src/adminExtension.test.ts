import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionInfo, Project } from "@covey/protocol";
import { parseAdminArgs } from "./admin.js";
import { approvalQuestion, renderExtensions, resolveScope, runExtension, type ExtensionFleet } from "./adminExtension.js";
import type { Rpc } from "./loop.js";

test("the extension verbs parse, and each save names exactly one scope", () => {
  assert.deepEqual(parseAdminArgs(["admin", "extension", "list"]), { request: { kind: "extension", action: "list" } });
  assert.deepEqual(parseAdminArgs(["admin", "extension", "save", "t", "--fleet", "work", "--rev", "3"]), { request: { kind: "extension", action: "save", name: "t", scope: { kind: "fleet", fleet: "work" }, rev: 3 } });
  assert.deepEqual(parseAdminArgs(["admin", "extension", "save", "t", "--covey"]), { request: { kind: "extension", action: "save", name: "t", scope: { kind: "covey" } } });
  assert.deepEqual(parseAdminArgs(["admin", "extension", "approve", "t"]), { request: { kind: "extension", action: "approve", name: "t" } });
  assert.match((parseAdminArgs(["admin", "extension", "save", "t"]) as { error: string }).error, /exactly one scope/);
  assert.match((parseAdminArgs(["admin", "extension", "save", "t", "--covey", "--fleet", "w"]) as { error: string }).error, /exactly one scope/);
  assert.match((parseAdminArgs(["admin", "extension", "save", "t", "--covey", "--rev", "x"]) as { error: string }).error, /whole number/);
  assert.match((parseAdminArgs(["admin", "extension", "remove"]) as { error: string }).error, /needs the name/);
  assert.deepEqual(parseAdminArgs(["admin", "--on", "box,lab", "extension", "approve", "t"]), { request: { kind: "extension", action: "approve", name: "t", on: "box,lab" } });
  assert.deepEqual(parseAdminArgs(["admin", "extension", "sync", "t", "--on", "box", "--from", "lab"]), { request: { kind: "extension", action: "sync", name: "t", from: "lab", on: "box" } });
  assert.deepEqual(parseAdminArgs(["admin", "extensions"]), { request: { kind: "extension", action: "fleet" } });
  assert.match((parseAdminArgs(["admin", "extension", "approve", "t", "--from", "lab"]) as { error: string }).error, /--from/);
  assert.deepEqual(parseAdminArgs(["admin", "secret", "set", "JIRA_TOKEN", "--machine", "--stdin"], { stdin: () => "v\n" }), { request: { kind: "secret", key: "JIRA_TOKEN", value: "v", scope: { machine: true } } });
});

const info = (o: Partial<ExtensionInfo> = {}): ExtensionInfo => ({
  name: "t", scope: { kind: "covey" }, rev: 2, hash: "h", approvedHash: null, state: "unapproved", skills: ["a"], secrets: [], unsupported: [], ...o,
});

test("a project scope is resolved to its pool, and a name that fits two is refused", () => {
  const p = (id: string, title: string, identity: string) => ({ id, title, repositoryIdentity: identity } as Project);
  const ps = [p("aaa1", "Api", "org/api"), p("aaa2", "Web", "org/web")];
  assert.deepEqual(resolveScope({ kind: "project", project: "api" }, ps), { kind: "project", pool: "org/api" });
  assert.match((resolveScope({ kind: "project", project: "aaa" }, ps) as { error: string }).error, /more than one/);
  assert.match((resolveScope({ kind: "project", project: "zzz" }, ps) as { error: string }).error, /holds no project/);
});

test("save writes from the rev it read, approve sends the hash it read, and the lines say what is next", async () => {
  const calls: [string, unknown][] = [];
  const rpc = { call: async (m: string, p: unknown) => { calls.push([m, p]); return m === "extension.list" ? { extensions: [info()] } : info({ rev: 3 }); } } as unknown as Rpc;
  const saved = await runExtension({ kind: "extension", action: "save", name: "t", scope: { kind: "covey" } }, rpc);
  assert.deepEqual(calls[1], ["extension.save", { name: "t", scope: { kind: "covey" }, rev: 2 }]);
  assert.match(saved.lines[0]!, /not approved yet: covey admin extension approve t/);
  await runExtension({ kind: "extension", action: "approve", name: "t" }, rpc);
  assert.deepEqual(calls.at(-1), ["extension.approve", { name: "t", hash: "h", rev: 2 }]);
  assert.deepEqual((await runExtension({ kind: "extension", action: "approve", name: "x" }, rpc)).ok, false);
  assert.match(renderExtensions([info({ state: "suspended", reason: "a.md changed since a person approved it" })])[0]!, /suspended \(a\.md changed/);
});

// ---- the fleet route (step 1b) --------------------------------------------

/** A fake machine: its extension list, and every call it was sent. */
function machine(name: string, held: ExtensionInfo[], refuse?: string) {
  const calls: [string, unknown][] = [];
  const rpc = {
    call: async (m: string, p: unknown) => {
      calls.push([m, p]);
      if (m === "extension.list") return { extensions: held };
      if (m === "extension.export") return { name: "t", scope: { kind: "covey" }, rev: 5, hash: "h", files: {} };
      if (refuse && m === "extension.approve") throw new Error(refuse);
      if (m === "extension.put") return info({ rev: 5, hash: "h" });
      if (m === "extension.approve") return info({ rev: 5, hash: "h", state: "approved", approvedHash: "h" });
      return { ok: true };
    },
  } as unknown as Rpc;
  return { name, rpc, calls };
}
const fleetOf = (...ms: ReturnType<typeof machine>[]): ExtensionFleet => ({
  here: "home",
  reach: async (names) => ({ reached: ms.filter((m) => names.includes(m.name)), errors: names.filter((n) => !ms.some((m) => m.name === n)).map((n) => `${n} did not answer: asleep`) }),
  all: async () => ({ reached: ms, missed: [] }),
});

test("approve --on asks the reader once, here, and sends the hash to each machine with its own rev", async () => {
  const here = machine("home", [info({ state: "approved", approvedHash: "h" })]);
  const a = machine("a", [info({ rev: 4, hash: "h" })]);
  const b = machine("b", [info({ rev: 5, hash: "h" })]);
  const out = await runExtension({ kind: "extension", action: "approve", name: "t" }, here.rpc, fleetOf(a, b), "a,b");
  assert.equal(out.ok, true);
  const asks = here.calls.filter(([m]) => m === "admin.ask");
  assert.equal(asks.length, 1);
  assert.match((asks[0]![1] as { summary: string }).summary, /on a, b/);
  assert.deepEqual(a.calls.at(-1), ["extension.approve", { name: "t", hash: "h", rev: 4 }]);
  assert.deepEqual(b.calls.at(-1), ["extension.approve", { name: "t", hash: "h", rev: 5 }]);
});

test("approve --on names a machine whose files differ, never asks about it, and still approves the rest", async () => {
  const here = machine("home", [info()]);
  const same = machine("a", [info({ hash: "h" })]);
  const other = machine("b", [info({ hash: "different" })]);
  const out = await runExtension({ kind: "extension", action: "approve", name: "t" }, here.rpc, fleetOf(same, other), "a,b");
  assert.equal(out.ok, false);
  assert.match(out.lines.join("\n"), /b: refused: its files hash to different, not to h/);
  const asked = here.calls.find(([m]) => m === "admin.ask")![1] as { summary: string; details: string };
  assert.equal(asked.summary, "Approve the extension t on a", "one plain line, naming only the machine that can take it");
  assert.match(asked.details, /for all of covey on a, at rev/);
  assert.equal(other.calls.some(([m]) => m === "extension.approve"), false);
  // Nothing is asked when nobody can take it.
  const alone = machine("home", [info()]);
  await runExtension({ kind: "extension", action: "approve", name: "t" }, alone.rpc, fleetOf(other), "b");
  assert.equal(alone.calls.some(([m]) => m === "admin.ask"), false);
});

test("a daemon that refuses the hash is named, and the reader's no stops it all", async () => {
  const here = machine("home", [info()]);
  const refusing = machine("a", [info()], "its files changed");
  const out = await runExtension({ kind: "extension", action: "approve", name: "t" }, here.rpc, fleetOf(refusing), "a");
  assert.match(out.lines.join("\n"), /a: refused: its files changed/);
  const no = { call: async (m: string) => { if (m === "admin.ask") throw new Error("the reader said no"); return { extensions: [info()] }; } } as unknown as Rpc;
  await assert.rejects(runExtension({ kind: "extension", action: "approve", name: "t" }, no, fleetOf(machine("a", [info()])), "a"), /reader said no/);
});

test("put sends the files and approves nothing; sync approves the hash the reader approved and asks nothing", async () => {
  const here = machine("home", [info({ state: "approved", approvedHash: "h", rev: 5 })]);
  const a = machine("a", [info({ rev: 3 })]);
  const put = await runExtension({ kind: "extension", action: "put", name: "t" }, here.rpc, fleetOf(a), "a");
  assert.match(put.lines[0]!, /a: put t at rev 5, not approved yet: covey admin extension approve t --on a/);
  assert.equal(a.calls.some(([m]) => m === "extension.approve"), false);
  assert.deepEqual(a.calls.find(([m]) => m === "extension.put")![1], { bundle: { name: "t", scope: { kind: "covey" }, rev: 5, hash: "h", files: {} }, rev: 3 });
  const sync = await runExtension({ kind: "extension", action: "sync", name: "t" }, here.rpc, fleetOf(a), "a");
  assert.equal(sync.ok, true);
  assert.match(sync.lines[0]!, /a: put t at rev 5, approved/);
  assert.equal(here.calls.some(([m]) => m === "admin.ask"), false);
  assert.deepEqual(a.calls.at(-1), ["extension.approve", { name: "t", hash: "h", rev: 5 }]);
});

test("sync refuses a set nobody approved, and an unreachable machine is named", async () => {
  const here = machine("home", [info({ state: "suspended", reason: "a.md changed since a person approved it" })]);
  const refused = await runExtension({ kind: "extension", action: "sync", name: "t" }, here.rpc, fleetOf(machine("a", [])), "a");
  assert.equal(refused.ok, false);
  assert.match(refused.lines[0]!, /no approved set to send/);
  const ok = machine("home", [info({ state: "approved", approvedHash: "h" })]);
  const away = await runExtension({ kind: "extension", action: "put", name: "t" }, ok.rpc, fleetOf(), "far");
  assert.equal(away.ok, false);
  assert.match(away.lines[0]!, /far did not answer: asleep/);
  const self = await runExtension({ kind: "extension", action: "put", name: "t" }, ok.rpc, fleetOf(), "home");
  assert.match(self.lines[0]!, /home is this machine/);
});

test("extensions lists every machine and says which one is behind", async () => {
  const here = machine("home", [info({ rev: 5, state: "approved" })]);
  const a = machine("a", [info({ rev: 3, state: "approved" })]);
  const out = await runExtension({ kind: "extension", action: "fleet" }, here.rpc, fleetOf(a));
  const text = out.lines.join("\n");
  assert.match(text, /home \(this machine\)/);
  assert.match(text, /t at rev 3, the fleet is at rev 5/);
  assert.doesNotMatch(text, /home[\s\S]*at rev 3, the fleet[\s\S]*\na\n/);
});

test("the question names what will run and where", () => {
  const q = approvalQuestion(info({ hash: "abcdef1234567890", secrets: ["JIRA_TOKEN"], unsupported: ["rules"] }), ["a", "b"]);
  assert.match(q, /Approve the extension t for all of covey on a, b, at rev \d+/);
  assert.match(q, /JIRA_TOKEN/);
  assert.match(q, /declares rules/);
});

test("the question names the forge, the rules and the actions, because each runs a command", () => {
  const q = approvalQuestion(info({ hash: "abcdef1234567890", forge: ["pullRequest", "merge"], rules: ["mail"], actions: [{ id: "open-workspace", label: "Open" }] }), ["box"]);
  assert.match(q, /forge of every project in that scope: the commands pullRequest, merge/);
  assert.match(q, /the rules mail, which act when an event in that scope happens and may run its commands/);
  assert.match(q, /the actions open-workspace/);
});

test("approve --on refuses a machine with the same files at another scope, because the hash does not cover the scope", async () => {
  const here = machine("home", [info({ scope: { kind: "project", pool: "org/x" } })]);
  const wide = machine("a", [info({ scope: { kind: "covey" } })]);
  const out = await runExtension({ kind: "extension", action: "approve", name: "t" }, here.rpc, fleetOf(wide), "a");
  assert.equal(out.ok, false);
  assert.match(out.lines.join("\n"), /a: refused: it holds t at another scope/);
  assert.equal(wide.calls.some(([m]) => m === "extension.approve"), false);
  assert.equal(here.calls.some(([m]) => m === "admin.ask"), false);
});

test("a sync that leaves the extension suspended is not a success", async () => {
  const here = machine("home", [info({ state: "approved", approvedHash: "h", rev: 5 })]);
  const a = machine("a", []);
  a.rpc.call = (async (m: string) => m === "extension.list" ? { extensions: [] } : m === "extension.put" ? info({ rev: 5 }) : m === "extension.approve" ? info({ rev: 5, state: "suspended", reason: "the secret X is not set on a" }) : { ok: true }) as Rpc["call"];
  const out = await runExtension({ kind: "extension", action: "sync", name: "t" }, here.rpc, fleetOf(a), "a");
  assert.equal(out.ok, false);
  assert.match(out.lines[0]!, /approved, but suspended/);
});

test("the owner verbs parse: owner needs --to, and --owner belongs to put", () => {
  assert.deepEqual(parseAdminArgs(["admin", "extension", "owner", "files", "--to", "box"]), { request: { kind: "extension", action: "owner", name: "files", to: "box" } });
  assert.match((parseAdminArgs(["admin", "extension", "owner", "files"]) as { error: string }).error, /needs --to/);
  assert.deepEqual(parseAdminArgs(["admin", "extension", "put", "files", "--on", "box", "--owner", "lab"]), { request: { kind: "extension", action: "put", name: "files", owner: "lab", on: "box" } });
  assert.match((parseAdminArgs(["admin", "extension", "approve", "files", "--owner", "lab"]) as { error: string }).error, /belongs to extension put/);
});

test("a listing says where each source runs and how it fared", () => {
  const lines = renderExtensions([info({ sources: [
    { id: "a", every: "1m", backfill: false, runsOn: "box", runsHere: false, state: "elsewhere", reason: "runs on box, and this machine does not run it" },
    { id: "b", every: "5m", backfill: true, runsOn: "test", runsHere: true, state: "ok", lastRunAt: "2026-01-01T00:00:00Z", lastEvents: 2, notice: "could not run newThread" },
  ] })]);
  const text = lines.join("\n");
  assert.match(text, /source a every 1m, runs on box: elsewhere: runs on box/);
  assert.match(text, /source b every 5m, backfill, runs on test: ok, last run 2026-01-01T00:00:00Z made 2 events. Last action: could not run newThread/);
});

test("moving the owner asks the reader first and sets it on each machine that holds the extension", async () => {
  const calls: [string, string, unknown][] = [];
  const mk = (name: string, ext: ExtensionInfo | null): { name: string; rpc: Rpc; info: never } => ({
    name, info: { machineId: `id-${name}`, name } as never,
    rpc: { call: async (m: string, p: unknown) => { calls.push([name, m, p]); return m === "extension.list" ? { extensions: ext ? [ext] : [] } : {}; } } as unknown as Rpc,
  });
  const held = info({ sources: [{ id: "a", every: "1m", backfill: false, runsOn: "here", runsHere: true, state: "ok" }] });
  const here = mk("here", held);
  const box = mk("box", held);
  const fleet: ExtensionFleet = { here: "here", hereId: "id-here", all: async () => ({ reached: [box], missed: [{ name: "lab", why: "asleep" }] }), reach: async () => ({ reached: [box], errors: [] }) };
  const out = await runExtension({ kind: "extension", action: "owner", name: "t", to: "box" }, here.rpc, fleet);
  assert.ok(out.ok, out.lines.join("\n"));
  const order = calls.map(([n, m]) => `${n}:${m}`);
  assert.ok(order.indexOf("here:admin.ask") < order.indexOf("here:extension.setOwner"), "the reader is asked before anything moves");
  assert.deepEqual(calls.filter(([, m]) => m === "extension.setOwner").map(([n, , p]) => [n, p]), [["here", { name: "t", owner: { id: "id-box", name: "box" } }], ["box", { name: "t", owner: { id: "id-box", name: "box" } }]]);
  assert.ok(out.lines.some((l) => /lab did not answer: asleep/.test(l)));
});

test("a panel is a line in the list and a sentence in the question the reader answers (#249)", () => {
  const panel = { extension: "t", id: "files", place: "sidebar" as const, title: "Folder", scope: { kind: "covey" as const }, fleet: null, owner: { id: "m1", name: "box" }, runsHere: true, state: "failed" as const, reason: "the folder is locked", rows: [], every: "5m" };
  const e = info({ panels: [panel], owner: { id: "m1", name: "box" } });
  assert.match(renderExtensions([e]).join("\n"), /panel files \(sidebar\) every 5m, runs on box: failed: the folder is locked/);
  assert.match(approvalQuestion(e, ["box"]), /it runs the panel files every 5m on box only, with its secrets, and shows the rows they print to every client of the scope; no code of it runs in a client/);
});

test("disable and enable parse, call the daemon once, and say the state", async () => {
  assert.deepEqual(parseAdminArgs(["admin", "extension", "disable", "t"]), { request: { kind: "extension", action: "disable", name: "t" } });
  assert.deepEqual(parseAdminArgs(["admin", "extension", "enable", "t"]), { request: { kind: "extension", action: "enable", name: "t" } });
  assert.match((parseAdminArgs(["admin", "extension", "enable"]) as { error: string }).error, /needs the name/);
  const calls: [string, unknown][] = [];
  const rpc = { call: async (m: string, p: unknown) => { calls.push([m, p]); return m === "extension.list" ? { extensions: [info({ state: "approved", approvedHash: "h" })] } : info({ state: "disabled", reason: "switched off on box" }); } } as unknown as Rpc;
  const out = await runExtension({ kind: "extension", action: "disable", name: "t" }, rpc);
  assert.deepEqual(calls.at(-1), ["extension.disable", { name: "t" }]);
  assert.deepEqual(out.lines, ["t is disabled (switched off on box)"]);
  assert.match(renderExtensions([info({ state: "disabled", reason: "switched off on box" })])[0]!, /disabled \(switched off on box\)/);
  const fleet = { here: "a", reach: async () => ({ reached: [], errors: [] }), all: async () => ({ reached: [], missed: [] }) } as ExtensionFleet;
  const far = await runExtension({ kind: "extension", action: "disable", name: "t" }, rpc, fleet, "box");
  assert.equal(far.ok, false);
  assert.match(far.lines[0]!, /acts on this machine/);
});
