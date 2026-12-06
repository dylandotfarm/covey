import { test } from "node:test";
import assert from "node:assert/strict";
import { COVEY_CHAT_LOCAL_ID, type Project } from "@covey/protocol";
import { briefOf, findProject, machineError } from "./newThread.js";

const p = (id: string, title: string, extra: Partial<Project> = {}): Project => ({ id, title, workspaceRoot: "/x", defaultModel: null, createdAt: "", updatedAt: "", ...extra } as Project);
const projects = [p("a1", "API", { repositoryIdentity: "acme/api", baseBranch: "main" }), p("b2", "Docs", { repositoryIdentity: "acme/docs" }), p("c3", "api", { kind: "local", localId: "api2" }), p("d4", "Old", { repositoryIdentity: "acme/old", archivedAt: "2026-01-01" })];

test("a project is found by id, owner/repo or title, and a name that fits two is refused", () => {
  assert.equal((findProject(projects, "acme/docs") as Project).id, "b2");
  assert.equal((findProject(projects, "b2") as Project).id, "b2");
  assert.match((findProject(projects, "api") as { error: string }).error, /names 2 projects/);
  assert.match((findProject(projects, "nothing") as { error: string }).error, /holds no project named nothing/);
});

test("a project in the archive is refused by name", () => {
  assert.match((findProject(projects, "acme/old") as { error: string }).error, /is archived/);
});

test("a machine the rule names must be this one", () => {
  const here = { id: "m1", name: "Box" };
  assert.equal(machineError(undefined, here), null);
  assert.equal(machineError("box", here), null);
  assert.equal(machineError("M1", here), null);
  assert.match(machineError("laptop", here)!, /A daemon never starts a thread on another machine/);
});

test("the brief is data.brief and nothing else", () => {
  const ev = (data: Record<string, unknown>) => ({ kind: "x.y", key: "k", data }) as never;
  assert.equal(briefOf(ev({ brief: "do it" })), "do it");
  assert.match((briefOf(ev({})) as { error: string }).error, /carries no data\.brief/);
  assert.match((briefOf(ev({ brief: "  " })) as { error: string }).error, /carries no data\.brief/);
});

test("the covey chat's project is never a target, because its sessions hold the admin key", () => {
  const chat = p("chat", "covey", { kind: "local", localId: COVEY_CHAT_LOCAL_ID });
  const repo = p("r1", "covey", { repositoryIdentity: "me/covey" });
  assert.match((findProject([chat], "covey") as { error: string }).error, /holds no project named covey/);
  assert.match((findProject([chat], COVEY_CHAT_LOCAL_ID) as { error: string }).error, /holds no project named/);
  assert.match((findProject([chat], "chat") as { error: string }).error, /holds no project named/);
  // The reader's own project of that title is found, and is not called ambiguous.
  assert.equal((findProject([chat, repo], "covey") as Project).id, "r1");
});
