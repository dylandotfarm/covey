/**
 * The covey title row (#247): the sidebar's header is a row, and selecting it
 * opens the covey chat.
 *
 * The row is painted in the header and never in the list, the chat's project
 * is never a project row, and once a machine of the fleet holds the chat the
 * row carries its thread, so it previews and paints like a thread row.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.COVEY_CONFIG = mkdtempSync(join(tmpdir(), "covey-tui-chat-"));

import type { MachineInfo, Project, Thread } from "@covey/protocol";
import { chatTarget } from "@covey/client";
import { CHAT_ROW_KEY, chatMachines, chatRow, projectGroups, sidebarRows, type AppState, type MachineState } from "./store.js";
import { sidebarCells } from "./sidebar.js";

const project = (id: string, over: Partial<Project> = {}): Project => ({
  id, title: id, workspaceRoot: `/p/${id}`, repositoryIdentity: null, defaultModel: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...over,
});
const CHAT = project("chat", { title: "covey", kind: "local", localId: ".covey" });
const NOTES = project("notes", { kind: "local", localId: "notes" });

const thread = (id: string, projectId: string, over: Partial<Thread> = {}): Thread => ({
  id, projectId, title: id, provider: "claude", sessionId: id, model: null, permissionMode: "default",
  branch: null, worktreePath: null, status: "idle", lastError: null, pendingApprovals: 0, queuedTurns: 0,
  latestTurn: null, lastMessageAt: "2026-01-02T00:00:00Z", archivedAt: null, pinnedAt: null, movedTo: null,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...over,
});

function machine(key: string, projects: Project[], threads: Thread[], conn: MachineState["conn"] = "connected"): MachineState {
  return {
    key, saved: { name: key, url: key }, conn, error: null,
    info: conn === "connected" ? ({ machineId: `id-${key}`, name: key, os: "linux", settings: {} } as unknown as MachineInfo) : null,
    projects: new Map(projects.map((p) => [p.id, p])), threads: new Map(threads.map((t) => [t.id, t])),
    runs: new Map(), update: null, restarting: false,
  } as unknown as MachineState;
}

const state = (...ms: MachineState[]): AppState =>
  ({ machines: new Map(ms.map((m) => [m.key, m])), order: ms.map((m) => m.key), expanded: {} }) as unknown as AppState;

test("the chat's project is no project row, and its title row is painted in the header, not the list", () => {
  const s = state(machine("box", [CHAT, NOTES], [thread("c1", "chat"), thread("n1", "notes")]));
  assert.deepEqual(projectGroups(s).map((g) => g.title), ["notes"]);
  assert.equal(sidebarRows(s).some((r) => r.thread?.id === "c1"), false, "the chat's thread is not a row of the tree");
  const rows = [chatRow(s), ...sidebarRows(s)];
  const cells = sidebarCells(rows);
  assert.equal(cells.some((c) => c.kind === "row" && c.index === 0), false);
  // The first project still has no blank line above it: the header is its top.
  assert.deepEqual(cells[0], { kind: "row", index: 1 });
});

test("once a machine of the fleet holds the chat, the row carries its live thread", () => {
  const s = state(
    machine("box", [NOTES], []),
    machine("pi", [CHAT], [thread("old", "chat", { archivedAt: "2026-01-03T00:00:00Z" }), thread("c1", "chat")]),
  );
  const row = chatRow(s);
  assert.equal(row.key, CHAT_ROW_KEY);
  assert.equal(row.machine, "pi");
  assert.equal(row.thread?.id, "c1", "an archived chat is not the chat");
  assert.deepEqual(chatTarget(chatMachines(s, row.fleet!), row.fleet!), { kind: "open", key: "pi" });
});

test("with no chat yet, the row names no thread and the reader picks between two machines", () => {
  const s = state(machine("box", [NOTES], []), machine("pi", [], []));
  const row = chatRow(s);
  assert.equal(row.thread, undefined);
  assert.deepEqual(chatTarget(chatMachines(s, row.fleet!), row.fleet!), { kind: "choose", keys: ["box", "pi"] });
});

test("a chat of a machine that is away opens when another machine holds a copy, and a chat that answers comes first", () => {
  const box = machine("box", [CHAT], [thread("c1", "chat")], "offline");
  assert.equal(chatRow(state(box, machine("mac", [], []))).thread, undefined, "with no copy there is nothing to open");
  box.copy = { key: "mac", machineId: "id-box", source: { machineId: "id-box", name: "box", syncedAt: null, threads: 1, behind: 0, error: null } };
  assert.equal(chatRow(state(box, machine("mac", [], []))).thread?.id, "c1");
  const on = chatRow(state(box, machine("mac", [CHAT], [thread("c2", "chat")])));
  assert.deepEqual([on.machine, on.thread?.id], ["mac", "c2"]);
});
