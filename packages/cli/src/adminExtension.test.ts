import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionInfo, Project } from "@covey/protocol";
import { parseAdminArgs } from "./admin.js";
import { renderExtensions, resolveScope, runExtension } from "./adminExtension.js";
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
  assert.match((parseAdminArgs(["admin", "--on", "box", "extension", "list"]) as { error: string }).error, /this machine only/);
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
