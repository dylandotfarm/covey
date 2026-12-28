import { test } from "node:test";
import assert from "node:assert/strict";
import type { AppBuildRun, GitHubIssue, GitHubPullRequest, MachineInfo, ModelChoice, Project, ReviewerState, ShellSnapshot, Thread, ThreadSnapshot, TimelineItem, UpdateStep } from "@covey/protocol";
import type { TaggedAttachment } from "@covey/client";
import {
  addMachine, addressLink, appBuildLabel, applyShellEvent, applyShellSnapshot, applyThreadEvent, applyThreadSnapshot, checksLabel, connectionSummary, emptyProjects, emptyState, findRefs, fleetRows, fleetsOf, machineFleet, holderOf, isCurrentAddress,
  baseHash, isGitHubAttachment, itemActions, itemHash, itemStateLabel, mediaHash, mediaKind, mediaSrc, openHomes, openView, orderedItems, projectRows, relTime, routeOf, rowSignature, sheetChoices, sheetKey, sheetNote, sheetRows, sheetTitle, viewRows, viewRowNumber,
  threadHash, threadRefs, threadStatusLabel, threadTone,
  attachmentRows, composerKey, httpBase, pendingAttachments, pendingBytes, sendableAttachments, setPendingAttachments, syncAttachments, threadFileSrc,
  threadMedia, chatChoice, chatChoosing, chatFleet, chatStep, chatThread,
  isSettingsHash, layoutOf, neighbourThread, SETTINGS_HASH, type ItemView,
  autoSidebarPx, DEFAULT_LAYOUT, layoutNote, readLayoutPrefs, WIDE_MIN_PX,
} from "./state.js";
import { forgeForms } from "@covey/client";

// The model rows as a daemon sends them: its own Claude Code's list, aliases
// and all, with `resolved` naming the wire id each alias stands for.
const MODELS: ModelChoice[] = [
  { id: "opus[1m]", label: "Opus (1M context)", resolved: "claude-opus-5[1m]", description: "Opus 5 with 1M context · Best for everyday, complex tasks" },
  { id: "claude-fable-5-1[1m]", label: "Fable", resolved: "claude-fable-5-1", description: "Fable 5.1 · Most capable for your hardest tasks" },
  { id: "sonnet", label: "Sonnet", resolved: "claude-sonnet-5", description: "Sonnet 5 · Efficient for routine tasks" },
];
const CLAUDE_DEFAULT: ModelChoice = { id: "", label: "Default (recommended)", resolved: "claude-opus-5[1m]", description: "Opus 5 with 1M context · Best for everyday, complex tasks" };
const info = (name: string, fleet?: string): MachineInfo => ({
  machineId: `${name}-id`, name, os: "linux", arch: "arm64", homeDir: "/home/x", daemonVersion: "t", protocolVersion: 1,
  capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null, ...(fleet ? { fleet } : {}) },
  models: MODELS, claudeDefaultModel: CLAUDE_DEFAULT,
});
const project = (id: string, title: string, repo: string | null = null): Project => ({ id, title, workspaceRoot: `/p/${id}`, repositoryIdentity: repo, defaultModel: null, createdAt: "2026-09-21T00:00:00Z", updatedAt: "2026-09-21T00:00:00Z" });
const thread = (id: string, projectId: string, extra: Partial<Thread> = {}): Thread => ({
  id, projectId, title: id, provider: "claude", sessionId: `s-${id}`, model: null, permissionMode: "default", branch: null, worktreePath: null,
  status: "idle", lastError: null, pendingApprovals: 0, queuedTurns: 0, latestTurn: null, lastMessageAt: null, archivedAt: null, pinnedAt: null, movedTo: null,
  createdAt: "2026-09-21T00:00:00Z", updatedAt: "2026-09-21T00:00:00Z", ...extra,
});
const item = (id: string, seq: number, text: string): TimelineItem => ({ id, threadId: "t1", turnId: null, seq, createdAt: "2026-09-21T00:00:00Z", updatedAt: "2026-09-21T00:00:00Z", kind: "assistant", text, streaming: false, model: null });
const snap = (name: string, projects: Project[], threads: Thread[], fleet?: string): ShellSnapshot => ({ seq: 1, machine: info(name, fleet), projects, threads });

test("the list groups live threads by project, newest first, pinned on top, archived and moved left out", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [project("b", "beta"), project("a", "alpha")], [
    thread("old", "a", { lastMessageAt: "2026-09-20T00:00:00Z" }),
    thread("new", "a", { lastMessageAt: "2026-09-21T00:00:00Z" }),
    thread("pin", "a", { lastMessageAt: "2026-09-19T00:00:00Z", pinnedAt: "2026-09-19T00:00:00Z" }),
    thread("gone", "a", { archivedAt: "2026-09-21T00:00:00Z" }),
    thread("moved", "b", { movedTo: { machineId: "z", threadId: "q" } }),
  ]));
  const rows = projectRows(s);
  assert.deepEqual(rows.map((r) => r.title), ["alpha", "beta"]);
  assert.deepEqual(rows[0]!.threads.map((t) => t.thread.id), ["pin", "new", "old"]);
  assert.deepEqual(rows[1]!.threads, []);
});

test("an archived project is no row here, and its threads go with it (#204)", () => {
  // The page has no archived section and no way to add or remove a project —
  // both are the TUI's — so what it owes the reader is the list the TUI shows
  // them. A thread left behind would be a row with no machine under it and no
  // way to make another thread in it.
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [
    project("a", "alpha"),
    { ...project("b", "beta"), archivedAt: "2026-10-01T00:00:00Z" },
  ], [thread("live", "a"), thread("away", "b")]));
  const rows = projectRows(s);
  assert.deepEqual(rows.map((r) => r.title), ["alpha"]);
  assert.deepEqual(rows[0]!.threads.map((t) => t.thread.id), ["live"]);
});

test("one repository on two machines is one row, with a home per machine and the threads of both", () => {
  const s = emptyState();
  const pi = addMachine(s, "ws://pi:3790", "pi", true);
  const box = addMachine(s, "ws://box:3790", "box");
  applyShellSnapshot(pi, snap("pi", [project("p1", "covey", "github.com/d/covey")], []));
  applyShellSnapshot(box, snap("box", [project("p9", "covey", "GitHub.com/d/covey"), project("s1", "slug-src", "github.com/d/slug")], [
    thread("web", "p9", { status: "running" }),
    thread("slug", "s1"),
  ]));
  pi.conn = "connected"; box.conn = "connected";
  const rows = projectRows(s);
  assert.deepEqual(rows.map((r) => r.title), ["covey", "slug-src"]);
  const covey = rows[0]!;
  assert.deepEqual(covey.homes.map((h) => h.machineName), ["pi", "box"]);
  assert.deepEqual(covey.threads.map((t) => `${t.machineName}/${t.thread.id}`), ["box/web"]);
  assert.equal(covey.active, 1);
  assert.deepEqual(openHomes(covey).map((h) => h.machine), ["ws://pi:3790", "ws://box:3790"]);
  // A machine that is not connected cannot take a new thread.
  box.conn = "offline";
  assert.deepEqual(openHomes(projectRows(s)[0]!).map((h) => h.machine), ["ws://pi:3790"]);
  // A project with no remote is its own row, keyed by its machine.
  applyShellEvent(s, box, { seq: 2, kind: "project.upserted", project: project("l", "scratch") });
  applyShellEvent(s, pi, { seq: 2, kind: "project.upserted", project: project("l", "scratch") });
  assert.equal(projectRows(s).filter((r) => r.title === "scratch").length, 2);
});

test("one repository on two base branches is two rows, each with its own threads", () => {
  const s = emptyState();
  const pi = addMachine(s, "ws://pi:3790", "pi", true);
  const onMain = project("p-main", "covey", "github.com/dylandotfarm/covey");
  const onFeature = { ...project("p-feat", "covey", "github.com/dylandotfarm/covey"), baseBranch: "ui-rework" };
  applyShellSnapshot(pi, snap("pi", [onMain, onFeature], [thread("a", "p-main"), thread("b", "p-feat")]));
  pi.conn = "connected";
  const rows = projectRows(s);
  assert.deepEqual(rows.map((r) => [r.key, r.base]), [
    ["repo:github.com/dylandotfarm/covey", null],
    ["repo:github.com/dylandotfarm/covey#ui-rework", "ui-rework"],
  ], "the row on the remote's default branch keeps the key it always had");
  assert.deepEqual(rows.map((r) => r.threads.map((t) => t.thread.id)), [["a"], ["b"]]);
});

test("one repository in two fleets is two rows, and neither pools the other's machines", () => {
  // The line a fleet draws is real and not a heading: work must never land on
  // the machine in the living room. So the same repository cloned at work and
  // at home is two rows, each with its own machines and its own threads — the
  // rule `projectGroups` has kept in the TUI since fleets existed.
  const s = emptyState();
  const home = addMachine(s, "ws://pi:3790", "pi", true);
  const work = addMachine(s, "ws://desk:3790", "desk");
  applyShellSnapshot(home, snap("pi", [project("p1", "covey", "github.com/d/covey")], [thread("mine", "p1")]));
  applyShellSnapshot(work, snap("desk", [project("p2", "covey", "github.com/d/covey")], [thread("theirs", "p2")], "work"));
  home.conn = "connected"; work.conn = "connected";

  const rows = projectRows(s);
  assert.deepEqual(rows.map((r) => [r.fleet, r.key]), [
    ["covey", "repo:github.com/d/covey"],
    ["work", "work/repo:github.com/d/covey"],
  ], "the row in the default fleet keeps the key it always had, so no fold moves");
  assert.deepEqual(rows.map((r) => r.homes.map((h) => h.machineName)), [["pi"], ["desk"]]);
  assert.deepEqual(rows.map((r) => r.threads.map((t) => t.thread.id)), [["mine"], ["theirs"]]);

  // And one fleet at a time is what the app's own screen asks for.
  assert.deepEqual(projectRows(s, "work").map((r) => r.threads.map((t) => t.thread.id)), [["theirs"]]);
  // `Work` and `work` are one fleet, whatever a reader typed where.
  assert.deepEqual(projectRows(s, "Work").map((r) => r.key), ["work/repo:github.com/d/covey"]);
  assert.deepEqual(projectRows(s, "covey").map((r) => r.threads.map((t) => t.thread.id)), [["mine"]]);
});

test("two machines of one fleet still pool their repository", () => {
  // The other half of the rule: the line is between fleets and not between
  // machines, so a fleet with two machines holding one repository is one row.
  const s = emptyState();
  const a = addMachine(s, "ws://a:3790", "a", true);
  const b = addMachine(s, "ws://b:3790", "b");
  applyShellSnapshot(a, snap("a", [project("p1", "covey", "github.com/d/covey")], [thread("one", "p1")], "work"));
  applyShellSnapshot(b, snap("b", [project("p2", "covey", "github.com/d/covey")], [thread("two", "p2")], "Work"));
  const rows = projectRows(s);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.homes.map((h) => h.machineName), ["a", "b"]);
  assert.deepEqual(rows[0]!.threads.map((t) => t.thread.id).sort(), ["one", "two"]);
});

test("the fleets are the default one first, and a machine that is away keeps the fleet it last said", () => {
  const s = emptyState();
  const home = addMachine(s, "ws://pi:3790", "pi", true);
  const work = addMachine(s, "ws://desk:3790", "desk");
  applyShellSnapshot(home, snap("pi", [], []));
  applyShellSnapshot(work, snap("desk", [], [], "work"));
  assert.deepEqual(fleetsOf(s), ["covey", "work"]);
  assert.equal(machineFleet(work), "work");

  // The machine goes away. Its own answer is gone and the cache answers for
  // it, because dropping it into the default fleet would move a reader's work
  // from one list to another for as long as the machine is asleep.
  work.info = null;
  work.conn = "offline";
  assert.equal(machineFleet(work), "work");
  assert.deepEqual(fleetsOf(s), ["covey", "work"]);

  // A machine moved back to the default fleet clears the cache with it.
  applyShellEvent(s, work, { seq: 2, kind: "machine.updated", machine: info("desk") });
  assert.equal(work.fleet, undefined);
  assert.equal(machineFleet(work), "covey");
  assert.deepEqual(fleetsOf(s), ["covey"]);
});

test("a fleet row counts what is inside it, and says when something waits on the reader", () => {
  const s = emptyState();
  const home = addMachine(s, "ws://pi:3790", "pi", true);
  const work = addMachine(s, "ws://desk:3790", "desk");
  const laptop = addMachine(s, "ws://lap:3790", "lap");
  applyShellSnapshot(home, snap("pi", [project("h", "notes")], [thread("chat", "h")]));
  applyShellSnapshot(work, snap("desk", [project("w1", "api", "github.com/d/api"), project("w2", "app", "github.com/d/app")], [
    thread("busy", "w1", { status: "running" }),
    thread("asks", "w2", { pendingApprovals: 1 }),
  ], "work"));
  applyShellSnapshot(laptop, snap("lap", [project("w3", "api", "github.com/d/api")], [], "work"));

  assert.deepEqual(fleetRows(s), [
    { name: "covey", key: "covey", machines: 1, projects: 1, threads: 1, active: 0, waiting: 0 },
    // Two projects over two machines: `api` is pooled, `app` is not. A thread
    // asking for an approval counts in both numbers, which is the rule the
    // project row under it already keeps: it is at work *and* it waits.
    { name: "work", key: "work", machines: 2, projects: 2, threads: 2, active: 2, waiting: 1 },
  ]);
});

test("an empty list says a machine did not answer, never that there is nothing there", () => {
  // A fleet member asleep must not read as a project with nothing in it: the
  // rule `covey threads` keeps, and #132's rule that one sentence must not
  // stand for two different states. It matters most on the app's fleet
  // screen, where the banner over the list speaks for the primary machine and
  // the primary is very often in another fleet.
  const s = emptyState();
  const pi = addMachine(s, "ws://pi:3790", "pi", true);
  const desk = addMachine(s, "ws://desk:3790", "desk");
  applyShellSnapshot(pi, snap("pi", [], []));
  applyShellSnapshot(desk, snap("desk", [], [], "work"));

  // Still dialling is a wait, not a machine that is off.
  assert.deepEqual(emptyProjects(s, "work"), { title: "Waiting for the machine…" });

  desk.conn = "offline";
  assert.deepEqual(emptyProjects(s, "work"), {
    title: "desk is not answering.",
    hint: "Its projects are here when it does.",
  });

  // Connected and empty is the plain sentence, and it names what to do.
  pi.conn = "connected";
  assert.deepEqual(emptyProjects(s, "covey"), { title: "No projects yet.", hint: "Start one in the TUI, and it appears here." });
  // Across every fleet, one machine away and one answering: the list is what
  // the one that answered holds, and the sentence names the one that did not.
  assert.deepEqual(emptyProjects(s), {
    title: "No projects yet.",
    hint: "desk is not answering, so anything there is not in this list.",
  });
});

test("a thread whose project the machine does not list is shown, not dropped", () => {
  const s = emptyState();
  const m = addMachine(s, "ws://m:3790", "m", true);
  applyShellSnapshot(m, snap("m", [], [thread("orphan", "nope")]));
  const rows = projectRows(s);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.threads[0]!.thread.id, "orphan");
  assert.equal(rows[0]!.homes.length, 0);
});

test("shell events fold in whole, and a thread on screen follows its own update on its own machine", () => {
  const s = emptyState();
  const a = addMachine(s, "ws://a:3790", "a", true);
  const b = addMachine(s, "ws://b:3790", "b");
  applyShellSnapshot(a, snap("a", [project("p", "alpha")], [thread("t1", "p")]));
  applyShellSnapshot(b, snap("b", [project("p", "alpha")], [thread("t1", "p")]));
  const v = openView(s, "ws://a:3790", "t1");
  applyShellEvent(s, b, { seq: 2, kind: "thread.upserted", thread: thread("t1", "p", { status: "running" }) });
  assert.equal(v.thread?.status, "idle", "the same thread id on another machine is another thread");
  applyShellEvent(s, a, { seq: 2, kind: "thread.upserted", thread: thread("t1", "p", { status: "running" }) });
  assert.equal(v.thread?.status, "running");
  applyShellEvent(s, a, { seq: 3, kind: "thread.removed", threadId: "t1" });
  assert.equal(a.threads.size, 0);
});

test("a re-sent item replaces its row, an event for another thread or machine is dropped, and seq never goes backwards", () => {
  const s = emptyState();
  const a = addMachine(s, "ws://a:3790", "a", true);
  applyShellSnapshot(a, snap("a", [project("p", "alpha")], [thread("t1", "p")]));
  const v = openView(s, "ws://a:3790", "t1");
  assert.equal(v.loading, true);
  const ts: ThreadSnapshot = { seq: 10, thread: thread("t1", "p"), items: [item("i2", 8, "second"), item("i1", 7, "first")], hasMore: false, commands: null };
  applyThreadSnapshot(v, ts);
  assert.equal(v.loading, false);
  assert.deepEqual(orderedItems(v).map((i) => i.id), ["i1", "i2"]);
  assert.equal(applyThreadEvent(s, "ws://a:3790", "t1", { seq: 11, kind: "item.upserted", item: item("i2", 8, "second, longer") }), true);
  assert.equal((v.items.get("i2") as { text: string }).text, "second, longer");
  assert.equal(v.seq, 11);
  applyThreadEvent(s, "ws://a:3790", "t1", { seq: 8, kind: "item.upserted", item: item("i2", 8, "again") });
  assert.equal(v.seq, 11);
  assert.equal(applyThreadEvent(s, "ws://a:3790", "other", { seq: 12, kind: "item.removed", itemId: "i1" }), false);
  assert.equal(applyThreadEvent(s, "ws://b:3790", "t1", { seq: 12, kind: "item.removed", itemId: "i1" }), false);
  assert.equal(v.items.size, 2);
});

test("thread.cleared empties the open thread in one event (#16)", () => {
  const s = emptyState();
  const a = addMachine(s, "ws://a:3790", "a", true);
  applyShellSnapshot(a, snap("a", [project("p", "alpha")], [thread("t1", "p")]));
  const v = openView(s, "ws://a:3790", "t1");
  applyThreadSnapshot(v, { seq: 10, thread: thread("t1", "p"), items: [item("i1", 7, "first"), item("i2", 8, "second")], hasMore: true, commands: null });

  assert.equal(applyThreadEvent(s, "ws://a:3790", "t1", { seq: 11, kind: "thread.cleared" }), true);
  assert.equal(v.items.size, 0);
  // There is no older page behind an empty transcript, so the page must not
  // offer to fetch one.
  assert.equal(v.hasMore, false);
  assert.equal(v.seq, 11);

  // And it is one thread's conversation, like every other thread event.
  assert.equal(applyThreadEvent(s, "ws://a:3790", "other", { seq: 12, kind: "thread.cleared" }), false);
});

test("the banner speaks for the primary alone; a fleet machine that is down is the settings page's business", () => {
  const s = emptyState();
  assert.equal(connectionSummary(s).state, "connecting");
  const pi = addMachine(s, "ws://pi:3790", "pi", true);
  const box = addMachine(s, "ws://box:3790", "box");
  pi.conn = "offline"; pi.connError = "no answer after 3 tries";
  assert.deepEqual(connectionSummary(s), { state: "offline", text: "offline · no answer after 3 tries · tap to retry" });
  pi.conn = "connected"; box.conn = "offline";
  assert.deepEqual(connectionSummary(s), { state: "connected", text: "" });
  box.conn = "connected";
  assert.deepEqual(connectionSummary(s), { state: "connected", text: "" });
});

test("the tone and the label read the same facts the TUI reads", () => {
  const running = thread("t", "a", { status: "running", latestTurn: { turnId: "x", state: "running", startedAt: "", completedAt: null } });
  assert.equal(threadTone(running), "busy");
  assert.equal(threadStatusLabel(running), "working");
  assert.equal(threadStatusLabel({ ...running, queuedTurns: 2 }), "working · 2 queued");
  const approval = { ...running, pendingApprovals: 1 };
  assert.equal(threadTone(approval), "waiting");
  assert.equal(threadStatusLabel(approval), "needs approval");
  const failed = thread("t", "a", { status: "error", lastError: "boom" });
  assert.equal(threadTone(failed), "error");
  assert.equal(threadStatusLabel(failed), "error: boom");
  const done = thread("t", "a", { latestTurn: { turnId: "x", state: "completed", startedAt: "", completedAt: "" } });
  assert.equal(threadTone(done), "done");
  assert.equal(threadStatusLabel(done), "idle");
});

// A background task woke the agent, so the thread works on nothing the reader
// sent (#156). The label is the only thing that can say so.
test("a turn no message asked for says it is background work", () => {
  const woken = thread("t", "a", { status: "running", latestTurn: { turnId: "x", state: "running", startedAt: "", completedAt: null, unprompted: true } });
  assert.equal(threadTone(woken), "busy");
  assert.equal(threadStatusLabel(woken), "background work");
  assert.equal(threadStatusLabel({ ...woken, queuedTurns: 2 }), "background work · 2 queued");
});

test("relTime says now, minutes, hours, days", () => {
  const now = Date.parse("2026-09-21T12:00:00Z");
  assert.equal(relTime("2026-09-21T11:59:30Z", now), "now");
  assert.equal(relTime("2026-09-21T11:30:00Z", now), "30m");
  assert.equal(relTime("2026-09-21T09:00:00Z", now), "3h");
  assert.equal(relTime("2026-09-18T12:00:00Z", now), "3d");
  assert.equal(relTime(null, now), "");
});

test("a link to another address carries the token, and the tailnet one does not", () => {
  assert.equal(addressLink({ kind: "lan", url: "http://192.168.1.2:3790/", reachable: true }, "tok"), "http://192.168.1.2:3790/?token=tok");
  assert.equal(addressLink({ kind: "mdns", url: "http://box.local:3790/", reachable: true }, "tok"), "http://box.local:3790/?token=tok");
  assert.equal(addressLink({ kind: "tailnet", url: "http://box.tail.ts.net:3790/", reachable: true }, "tok"), "http://box.tail.ts.net:3790/");
});

test("the page knows which address it is on", () => {
  assert.equal(isCurrentAddress("http://box.local:3790/", "http://box.local:3790"), true);
  assert.equal(isCurrentAddress("http://Box.local:3790/", "http://box.local:3790"), true);
  assert.equal(isCurrentAddress("http://192.168.1.2:3790/", "http://box.local:3790"), false);
});

test("the hash names a thread, an item, or the list (#108)", () => {
  assert.deepEqual(routeOf(""), null);
  assert.deepEqual(routeOf("#/t/ws%3A%2F%2Fbox%3A3790/t1"), { kind: "thread", machine: "ws://box:3790", threadId: "t1", media: false });
  assert.deepEqual(routeOf("#/gh/ws%3A%2F%2Fbox%3A3790/p1/12"), { kind: "item", machine: "ws://box:3790", projectId: "p1", number: 12, media: false });
  assert.deepEqual(routeOf("#/gh/m/p/x"), null);
  assert.equal(routeOf(itemHash("ws://box:3790", "p1", 12))?.kind, "item");
  assert.equal(routeOf(threadHash("ws://box:3790", "t1"))?.kind, "thread");
});

// ---------------------------------------------------------------------------
// A picture is a layer on the route, so back shuts it (#167)
// ---------------------------------------------------------------------------

test("a picture open over a screen is in the hash, as a layer on it", () => {
  // Without this the back control leaves the conversation and the picture
  // stays on the screen over the list: one gesture, a level skipped, and the
  // thing it should have shut still there.
  const t = threadHash("ws://box:3790", "t1");
  assert.deepEqual(routeOf(mediaHash(t)), { kind: "thread", machine: "ws://box:3790", threadId: "t1", media: true });
  const i = itemHash("ws://box:3790", "p1", 12);
  assert.deepEqual(routeOf(mediaHash(i)), { kind: "item", machine: "ws://box:3790", projectId: "p1", number: 12, media: true });
});

test("the screen under a picture is the route without the layer", () => {
  // This is what back returns to, and what a reload of a `/media` route is put
  // back to, so it has to be the hash the screen was reached by.
  const t = threadHash("ws://box:3790", "t1");
  assert.equal(baseHash(routeOf(mediaHash(t))), t);
  assert.equal(baseHash(routeOf(t)), t);
  const i = itemHash("ws://box:3790", "p1", 12);
  assert.equal(baseHash(routeOf(mediaHash(i))), i);
  assert.equal(baseHash(null), "");
});

test("the hash says that a picture is open and never which one", () => {
  // The source of an inline picture carries the machine's token, and
  // `readToken` takes the token out of the address bar on the first load on
  // purpose. A hash that named the picture would write it back into history.
  const hash = mediaHash(threadHash("ws://box:3790", "t1"));
  assert.doesNotMatch(hash, /token/);
  assert.equal(hash, "#/t/ws%3A%2F%2Fbox%3A3790/t1/media");
});

test("a layer over nothing is the list, not a layer", () => {
  // There would be no screen to shut it back to. `main.ts` refuses to open one
  // without a screen under it, and this is the other half of that rule.
  assert.equal(mediaHash(""), "");
  assert.equal(routeOf("#/media"), null);
});

test("a thread id that ends in the layer's own name is still a thread id", () => {
  // The suffix is taken off before the route is read, so a conversation whose
  // id ends in `media` must not read as a layer over a shorter one.
  const t = threadHash("ws://box:3790", "media");
  assert.deepEqual(routeOf(t), { kind: "thread", machine: "ws://box:3790", threadId: "media", media: false });
  assert.deepEqual(routeOf(mediaHash(t)), { kind: "thread", machine: "ws://box:3790", threadId: "media", media: true });
});

test("the #N references in a piece of text, with their offsets (#108)", () => {
  const forms = [...forgeForms({ issue: "https://github.com/o/r/issues/{n}" }), { prefix: "ABC-", then: "digits" as const, url: "https://x.example/{n}" }];
  const at = (text: string) => findRefs(text, forms).map((r) => ({ start: r.start, end: r.end, number: r.number }));
  assert.deepEqual(at("Took #94 (#95). Not item#3, not #123456."), [{ start: 5, end: 8, number: 94 }, { start: 10, end: 13, number: 95 }]);
  assert.deepEqual(at("#1"), [{ start: 0, end: 2, number: 1 }]);
  assert.deepEqual(at("no refs, and ABC-1 is an extension's form, which plain text does not read"), []);
  assert.deepEqual(findRefs("#1", []), [], "a forge that gives no link (#282)");
});

test("a thread's chips, an item's state word, its checks in one line, and the acts it offers (#108)", () => {
  const t = thread("t1", "p1", { issue: { number: 94, title: null, url: null, takenAt: "2026-09-21T00:00:00Z" }, pullRequest: { number: 12, url: "u", branch: "b", base: "main", openedAt: "2026-09-21T00:00:00Z" } });
  assert.deepEqual(threadRefs(t).map((r) => r.label), ["#94", "PR #12"]);
  // The sheet a hold raises has room to say what each one is (#115).
  assert.deepEqual(threadRefs(t).map((r) => r.menuLabel), ["View issue #94", "View pull request #12"]);
  assert.deepEqual(threadRefs(thread("t2", "p1")), []);
  const watched = thread("t3", "p1", { watch: { number: 7, state: "watching", reason: null, merge: "manual", mergeMethod: "merge", rounds: 0, maxRounds: 3, quiet: 0, cursor: { head: null, checks: null, reviews: [], comments: [], lineComments: [], state: "OPEN", mergeTried: null }, startedAt: "t", polledAt: null, endedAt: null, error: null } as never });
  assert.deepEqual(threadRefs(watched).map((r) => r.label), ["PR #7"]);

  const base = { number: 12, title: "t", url: "u", author: "a", body: "", createdAt: null, closedAt: null, labels: [], comments: [], viewer: "me", readAt: "r" };
  const pull = (over: Partial<GitHubPullRequest>): GitHubPullRequest => ({ kind: "pull", ...base, state: "OPEN", isDraft: false, headRefName: "b", baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "", additions: 1, deletions: 0, files: [], checks: [], reviews: [], mergedAt: null, ...over });
  const issue = (over: Partial<GitHubIssue>): GitHubIssue => ({ kind: "issue", ...base, state: "OPEN", ...over });
  assert.equal(itemStateLabel(pull({})), "open");
  assert.equal(itemStateLabel(pull({ isDraft: true })), "draft");
  assert.equal(itemStateLabel(pull({ state: "MERGED" })), "merged");
  assert.equal(itemStateLabel(pull({ state: "CLOSED" })), "closed");
  assert.equal(itemStateLabel(issue({ state: "CLOSED" })), "closed");

  const check = (state: "success" | "failure" | "pending" | "neutral") => ({ name: state, workflow: null, state, startedAt: null, url: null });
  assert.deepEqual(checksLabel(pull({})), { state: "none", text: "no checks" });
  assert.deepEqual(checksLabel(pull({ checks: [check("success"), check("neutral")] })), { state: "success", text: "1 passed, 1 skipped" });
  assert.deepEqual(checksLabel(pull({ checks: [check("success"), check("success")] })), { state: "success", text: "2 checks passed" });
  assert.deepEqual(checksLabel(pull({ checks: [check("success"), check("pending")] })), { state: "pending", text: "1 of 2 checks running" });
  assert.deepEqual(checksLabel(pull({ checks: [check("failure"), check("pending")] })), { state: "failure", text: "1 of 2 checks failed" });

  assert.deepEqual(itemActions(pull({})).map((a) => a.label), ["Approve", "Request changes", "Comment", "Merge", "Close"]);
  assert.deepEqual(itemActions(pull({ state: "MERGED" })).map((a) => a.label), ["Comment"]);
  assert.deepEqual(itemActions(pull({ state: "CLOSED" })).map((a) => a.label), ["Comment", "Reopen"]);
  assert.deepEqual(itemActions(issue({})).map((a) => a.label), ["Comment", "Close"]);
  assert.deepEqual(itemActions(issue({ state: "CLOSED" })).map((a) => a.label), ["Comment", "Reopen"]);
});

test("the thread that holds a number is found on its machine, and an archived one is not (#108)", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [project("p1", "one")], [
    thread("t1", "p1", { issue: { number: 94, title: null, url: null, takenAt: "t" } }),
    thread("t2", "p1", { pullRequest: { number: 12, url: "u", branch: "b", base: "main", openedAt: "t" }, archivedAt: "t" }),
  ]));
  assert.equal(holderOf(s, "ws://box:3790", "p1", 94)?.id, "t1");
  assert.equal(holderOf(s, "ws://box:3790", "p1", 12), null);
  assert.equal(holderOf(s, "ws://box:3790", "p2", 94), null);
  assert.equal(holderOf(s, "ws://nope", "p1", 94), null);
});

test("a GitHub attachment loads through the daemon with the page's token; anything else loads as it is (#110)", () => {
  const a = "https://github.com/user-attachments/assets/abc";
  assert.equal(isGitHubAttachment(a), true);
  assert.equal(isGitHubAttachment("https://private-user-images.githubusercontent.com/1/2.png?jwt=x"), true);
  assert.equal(isGitHubAttachment("https://github.com/o/r/blob/main/x.png"), false);
  assert.equal(isGitHubAttachment("https://x.example/a.png"), false);
  assert.equal(isGitHubAttachment("not a url"), false);
  assert.equal(mediaSrc(a, "tok"), `/media?url=${encodeURIComponent(a)}&token=tok`);
  assert.equal(mediaSrc(a, undefined), `/media?url=${encodeURIComponent(a)}`);
  assert.equal(mediaSrc("https://x.example/a.png", "tok"), "https://x.example/a.png");
  assert.equal(mediaKind("https://x.example/a.PNG?x=1"), "image");
  assert.equal(mediaKind("https://x.example/a.webm"), "video");
  assert.equal(mediaKind(a), "video", "a bare attachment is a video; an image comes in an image tag");
  assert.equal(mediaKind("https://x.example/page"), null);
});

// ---------------------------------------------------------------------------
// The settings sheet (#117)
// ---------------------------------------------------------------------------

test("the conversation sheet says what the thread runs, and its pages tick what is in force", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [project("p", "alpha")], [
    thread("t1", "p", { title: "fix the parser", model: "claude-sonnet-5", permissionMode: "acceptEdits", streaming: true }),
  ]));
  s.sheet = { target: { kind: "thread", machine: box.key, threadId: "t1" }, page: "" };

  assert.equal(sheetTitle(s, s.sheet), "fix the parser");
  // The thread was pinned by wire id; the machine offers the alias that covers
  // it, and `resolved` is what joins the two.
  assert.deepEqual(sheetRows(s, s.sheet).map((r) => [r.id, r.value ?? ""]), [
    ["model", "Sonnet"],
    ["mode", "Auto"],
    ["streaming", "On"],
    ["rename", ""],
    ["archive", ""],
  ]);
  // A row with no choices acts at once; the three settings open a page.
  assert.deepEqual(sheetRows(s, s.sheet).filter((r) => r.choices).map((r) => r.id), ["model", "mode", "streaming"]);

  s.sheet.page = "model";
  assert.equal(sheetTitle(s, s.sheet), "Model");
  const models = sheetChoices(s, s.sheet);
  assert.equal(models[0]!.id, "", "the first row hands the choice back to Claude's own settings");
  assert.equal(models[0]!.hint, "Opus 5 with 1M context", "and says which model that turns out to be");
  // The thread holds a wire id; the row that covers it is the alias, and it is
  // the row the page ticks.
  assert.deepEqual(models.filter((c) => c.current).map((c) => c.id), ["sonnet"]);
  // The rows are the machine's, not a list covey was built holding.
  assert.deepEqual(models.slice(1).map((c) => c.id), ["opus[1m]", "claude-fable-5-1[1m]", "sonnet"]);
  assert.equal(models[3]!.hint, "Sonnet 5 · Efficient for routine tasks", "each row says which version it is");

  // A thread always runs in one mode, so its page offers no "from Claude settings" row.
  s.sheet.page = "mode";
  const modes = sheetChoices(s, s.sheet);
  assert.ok(modes.every((c) => c.id !== ""));
  assert.deepEqual(modes.filter((c) => c.current).map((c) => c.id), ["acceptEdits"]);

  s.sheet.page = "streaming";
  assert.deepEqual(sheetChoices(s, s.sheet).filter((c) => c.current).map((c) => c.id), ["on"]);
});

test("the conversation sheet leads with the issue and the pull request a thread holds (#115)", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [project("p", "alpha")], [
    thread("t1", "p", {
      title: "fix the parser",
      issue: { number: 94, title: null, url: null, takenAt: "2026-09-21T00:00:00Z" },
      pullRequest: { number: 12, url: "u", branch: "b", base: "main", openedAt: "2026-09-21T00:00:00Z" },
    }),
  ]));
  s.sheet = { target: { kind: "thread", machine: box.key, threadId: "t1" }, page: "" };
  const rows = sheetRows(s, s.sheet);
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.id, r.label]), [
    ["view:94", "View issue #94"],
    ["view:12", "View pull request #12"],
  ]);
  // Each one acts at once, and none of them opens a page of choices.
  assert.ok(rows.slice(0, 2).every((r) => !r.choices));
  assert.deepEqual(rows.slice(2).map((r) => r.id), ["model", "mode", "streaming", "rename", "archive"]);

  assert.equal(viewRowNumber("view:94"), 94);
  assert.equal(viewRowNumber("model"), null);
  assert.equal(viewRowNumber("view:0"), null);
  assert.equal(viewRowNumber("view:x"), null);
});

test("a thread with no model of its own names the model it inherits, and streaming absent reads as off", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [project("p", "alpha")], [thread("t1", "p")]));
  s.sheet = { target: { kind: "thread", machine: box.key, threadId: "t1" }, page: "" };
  const rows = sheetRows(s, s.sheet);
  assert.equal(rows.find((r) => r.id === "model")!.value, "Opus 5 with 1M context", "what Claude Code's own default resolves to there");
  assert.equal(rows.find((r) => r.id === "streaming")!.value, "Off");
  s.sheet.page = "streaming";
  assert.deepEqual(sheetChoices(s, s.sheet).filter((c) => c.current).map((c) => c.id), ["off"]);
});

test("the model page offers what the machine's own Claude Code offers, and says what no model of its own means", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [project("p", "alpha")], [thread("t1", "p")]));
  s.sheet = { target: { kind: "thread", machine: box.key, threadId: "t1" }, page: "model" };
  // Nothing is pinned anywhere, so the first row is what Claude Code picks.
  assert.equal(sheetChoices(s, s.sheet)[0]!.hint, "Opus 5 with 1M context");

  // A default on the machine is what the thread inherits instead.
  const m = info("box");
  m.settings = { defaultModel: "sonnet", defaultPermissionMode: null, defaultStreaming: null };
  applyShellEvent(s, box, { seq: 2, kind: "machine.updated", machine: m });
  assert.equal(sheetChoices(s, s.sheet)[0]!.hint, "Sonnet");

  // And the project's own default beats the machine's.
  applyShellEvent(s, box, { seq: 3, kind: "project.upserted", project: { ...project("p", "alpha"), defaultModel: "claude-fable-5-1[1m]" } });
  assert.equal(sheetChoices(s, s.sheet)[0]!.hint, "Fable");
});

test("a machine that has not said which models it has keeps a picker, from the built-in list", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  // A daemon built before the model list existed, or one whose first read has
  // not answered yet. Either way the page still offers a model.
  const m = info("box");
  delete m.models;
  delete m.claudeDefaultModel;
  applyShellSnapshot(box, { seq: 1, machine: m, projects: [project("p", "alpha")], threads: [thread("t1", "p", { model: "claude-opus-5" })] });
  s.sheet = { target: { kind: "thread", machine: box.key, threadId: "t1" }, page: "model" };
  const choices = sheetChoices(s, s.sheet);
  assert.deepEqual(choices.map((c) => c.id), ["", "fable", "opus", "sonnet", "haiku"]);
  assert.equal(choices[0]!.hint, "the model the machine's Claude settings pick", "with nothing to say about what that resolves to");
  // A model no row covers is shown as itself. It is what the thread really
  // runs, and a wrong name would be worse than a plain one.
  assert.equal(sheetRows(s, s.sheet).find((r) => r.id === "model")!.value, "claude-opus-5");
});

test("the machine sheet is the defaults new threads there inherit, and may hand each one back to Claude's settings", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  const m = info("box");
  m.settings = { defaultModel: "claude-sonnet-5", defaultPermissionMode: null, defaultStreaming: true };
  applyShellSnapshot(box, { seq: 1, machine: m, projects: [], threads: [] });
  s.sheet = { target: { kind: "machine", machine: box.key }, page: "" };

  assert.equal(sheetTitle(s, s.sheet), "box");
  assert.deepEqual(sheetRows(s, s.sheet).map((r) => [r.id, r.value ?? ""]), [
    ["model", "Sonnet"],
    ["mode", "From Claude settings"],
    ["streaming", "On"],
    // A setting this daemon never sent reads as on: the archive is what covey
    // does unless the machine says otherwise.
    ["copies", "On"],
    ["archive", "On"],
    // This daemon sent no `sessionBudget`, so neither limit can name the
    // number it resolves to — and says the word alone rather than a guess.
    ["live", "from memory"],
    ["idle", "default"],
    // The decision model (#206) is off until a reader sets it.
    ["dec:provider", "not set"],
    ["dec:baseUrl", "not set"],
    ["dec:model", "not set"],
    ["dec:secret", "JEV_API_KEY"],
    ["dec:key", "unknown"],
    ["dec:threshold", "0.70 (the default)"],
  ]);
  assert.match(sheetNote(s, s.sheet), /Every new thread on box/, "a default is not what a running thread has");
  assert.equal(sheetNote(s, { target: { kind: "thread", machine: box.key, threadId: "t1" }, page: "" }), "", "a conversation's own settings need no caption");
  // A machine behind the rest of its fleet says so on its own sheet (#248).
  const ext = (rev: number) => [{ name: "rules", scope: { kind: "covey" as const }, rev, hash: "h", state: "approved" as const }];
  box.info!.extensions = ext(3);
  const peer = { ...box, key: "ws://peer", name: "peer", info: { ...box.info!, extensions: ext(5) } };
  s.machines.set(peer.key, peer as typeof box);
  assert.match(sheetNote(s, s.sheet), /Extensions: rules at rev 3, the fleet is at rev 5\./);

  s.sheet.page = "mode";
  const modes = sheetChoices(s, s.sheet);
  assert.equal(modes[0]!.id, "", "a machine may hold no opinion on the mode");
  assert.deepEqual(modes.filter((c) => c.current).map((c) => c.id), [""]);
});

test("the web server row is offered on a fleet machine and withheld from the one serving the page", () => {
  const s = emptyState();
  const here = addMachine(s, "ws://here:3790", "here", true);
  const there = addMachine(s, "ws://there:3790", "there");
  for (const [slot, name] of [[here, "here"], [there, "there"]] as const) {
    const m = info(name);
    m.settings = { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null, webEnabled: name === "here" ? true : null };
    applyShellSnapshot(slot, { seq: 1, machine: m, projects: [], threads: [] });
  }
  const ids = (key: string) => sheetRows(s, { target: { kind: "machine", machine: key }, page: "" }).map((r) => r.id);
  assert.ok(!ids(here.key).includes("web"), "the page must not offer to close itself");
  assert.deepEqual(ids(there.key), ["model", "mode", "streaming", "web", "copies", "archive", "live", "idle", "dec:provider", "dec:baseUrl", "dec:model", "dec:secret", "dec:key", "dec:threshold"]);
});

test("the session limits name the number the daemon resolved them to, and price the memory", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  const m = info("box");
  m.settings = { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null, sessionIdleMinutes: null, maxLiveSessions: null };
  m.sessionBudget = { idleMinutes: 120, liveLimit: 4, sessionMemoryBytes: 250 * 1024 * 1024 };
  applyShellSnapshot(box, { seq: 1, machine: m, projects: [], threads: [] });
  s.sheet = { target: { kind: "machine", machine: box.key }, page: "" };

  // "default" is not an answer a reader can act on; the number behind it is.
  const rows = sheetRows(s, s.sheet);
  assert.equal(rows.find((r) => r.id === "live")!.value, "from memory (4)");
  assert.equal(rows.find((r) => r.id === "idle")!.value, "default (2 hours)");

  s.sheet.page = "live";
  const live = sheetChoices(s, s.sheet);
  assert.deepEqual(live.filter((c) => c.current).map((c) => c.id), [""]);
  assert.equal(live[0]!.label, "From memory (4)");
  // The count of sessions is not what the reader is choosing — the memory is.
  assert.equal(live.find((c) => c.id === "4")!.hint, "about 1 GB");
  // The list reaches 32, because a quarter of a workstation's memory does.
  assert.equal(live.at(-1)!.label, "32 sessions");
  assert.match(sheetNote(s, s.sheet), /about 250 MB/);

  s.sheet.page = "idle";
  const idle = sheetChoices(s, s.sheet);
  assert.deepEqual(idle.map((c) => c.id), ["", "0", "15", "30", "60", "120", "240", "480"]);
  assert.equal(idle[1]!.label, "Never");
  assert.match(idle[1]!.hint!, /live-session limit/, "never is not the absence of a limit");
  assert.match(sheetNote(s, s.sheet), /resumes it from the transcript/);

  // A limit this machine holds itself reads as itself, on the row and ticked.
  m.settings.sessionIdleMinutes = 30;
  s.sheet.page = "";
  assert.equal(sheetRows(s, s.sheet).find((r) => r.id === "idle")!.value, "30 minutes");
  s.sheet.page = "idle";
  assert.deepEqual(sheetChoices(s, s.sheet).filter((c) => c.current).map((c) => c.id), ["30"]);
});

test("the sheet's key changes with what the sheet says, and with nothing else", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [project("p", "alpha")], [thread("t1", "p", { model: "claude-opus-5" })]));
  const sheet = { target: { kind: "thread" as const, machine: box.key, threadId: "t1" }, page: "" };
  const before = sheetKey(s, sheet);
  // A turn re-sending items changes nothing the sheet says.
  assert.equal(sheetKey(s, sheet), before);
  applyShellEvent(s, box, { kind: "thread.upserted", seq: 2, thread: thread("t1", "p", { model: "claude-haiku-4-5-20251001" }) });
  assert.notEqual(sheetKey(s, sheet), before);
});

test("a sheet about a thread that is gone has nothing to show, and does not throw", () => {
  const s = emptyState();
  addMachine(s, "ws://box:3790", "box", true);
  const sheet = { target: { kind: "thread" as const, machine: "ws://box:3790", threadId: "ghost" }, page: "model" };
  assert.deepEqual(sheetRows(s, sheet), []);
  assert.deepEqual(sheetChoices(s, sheet), []);
  assert.equal(sheetTitle(s, sheet), "Conversation");
});

// ---------------------------------------------------------------------------
// A file on the draft (#135)
// ---------------------------------------------------------------------------

/** One file waiting on a draft, as `applyDrop` leaves it. */
const pending = (name: string, tag: string, extra: Partial<TaggedAttachment> = {}): TaggedAttachment =>
  ({ name, path: name, mimeType: "image/png", tag, data: "AAAA", ...extra });

test("the files waiting on a draft are held per conversation, and a draft that lost a tag drops its file (#135)", () => {
  const s = emptyState();
  const key = "ws://box:3790";
  assert.deepEqual(pendingAttachments(s, key, "t1"), []);
  setPendingAttachments(s, key, "t1", [pending("a.png", "[a.png]"), pending("b.png", "[b.png]")]);
  setPendingAttachments(s, key, "t2", [pending("c.png", "[c.png]")]);
  assert.equal(composerKey(key, "t1"), "ws://box:3790:t1");
  assert.equal(pendingAttachments(s, key, "t1").length, 2);

  // The tag is the only record of a file. Delete the word, lose the file.
  assert.deepEqual(syncAttachments(s, key, "t1", "look at [a.png]").map((a) => a.name), ["a.png"]);
  assert.deepEqual(pendingAttachments(s, key, "t1").map((a) => a.name), ["a.png"]);
  assert.deepEqual(pendingAttachments(s, key, "t2").map((a) => a.name), ["c.png"], "the other conversation is untouched");
  assert.deepEqual(syncAttachments(s, key, "t1", "never mind"), []);
  assert.equal(s.attachments.has(composerKey(key, "t1")), false, "nothing left is no entry");
});

test("what goes over the wire is the files, without their tag and without the chips that stand for nothing (#135)", () => {
  const good = pending("a.png", "[a.png]");
  const bad: TaggedAttachment = { name: "big.bin", path: "", mimeType: "", tag: "[big.bin — over the limit]", failed: true };
  const sendable = sendableAttachments([good, bad]);
  assert.equal(sendable.length, 1, "a chip for a file that did not attach has no bytes behind it");
  assert.deepEqual(Object.keys(sendable[0]!).sort(), ["data", "mimeType", "name", "path"]);
  assert.equal("tag" in sendable[0]!, false, "the tag never reaches the wire");
  assert.equal(pendingBytes(sendable), 3, "four characters of base64 are three bytes");
  assert.equal(pendingBytes([]), 0);
});

test("a file dropped on a thread loads from the daemon that holds the thread, with that machine's token (#135)", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  const lan = addMachine(s, "ws://10.0.0.9:3790", "lan", false, "tok");
  assert.equal(httpBase("ws://box:3790"), "http://box:3790");
  assert.equal(httpBase("wss://box.tail.ts.net"), "https://box.tail.ts.net");

  const mine = threadFileSrc(box, "t1", "/w/.covey/threads/t1/files/shot.png");
  assert.equal(mine, "http://box:3790/file?thread=t1&path=%2Fw%2F.covey%2Fthreads%2Ft1%2Ffiles%2Fshot.png");
  // An `<img>` sends no header, so the token rides on the URL — and it is the
  // token of the machine that holds the thread, not the one that served the page.
  assert.match(threadFileSrc(lan, "t2", "/w/f.png"), /^http:\/\/10\.0\.0\.9:3790\/file\?thread=t2&path=%2Fw%2Ff\.png&token=tok$/);
  assert.equal(threadFileSrc(undefined, "t1", "/w/f.png"), "");
});

test("what a message's attachments are on the screen, with a dropped directory folded back into one (#135)", () => {
  const rows = attachmentRows([
    { name: "shot.png", path: "/f/shot.png", mimeType: "image/png" },
    { name: "clip.mp4", path: "/f/clip.mp4", mimeType: "video/mp4" },
    { name: "run.log", path: "/f/run.log", mimeType: "text/plain" },
    { name: "src/a.ts", path: "/f/tree/src/a.ts", mimeType: "text/plain", dir: "tree" },
    { name: "src/b.ts", path: "/f/tree/src/b.ts", mimeType: "text/plain", dir: "tree" },
  ]);
  assert.deepEqual(rows.map((r) => [r.kind, r.label]), [
    ["image", "shot.png"],
    ["video", "clip.mp4"],
    ["file", "run.log"],
    ["file", "tree/ (2 files)"],
  ]);
  assert.deepEqual(attachmentRows([]), []);
});

// ---- the transcript's rows (#149) ------------------------------------------

const lodItem = (id: string, extra: Record<string, unknown> = {}): TimelineItem =>
  ({ id, threadId: "t", turnId: "a", seq: Number(id.slice(1)), createdAt: "", updatedAt: "u1", kind: "tool", toolUseId: id, toolName: "Read", input: {}, summary: `Read ${id}`, status: "completed", output: null, isError: false, parentToolUseId: null, durationMs: 10, ...extra }) as TimelineItem;

const lodView = (items: TimelineItem[]): View =>
  ({ machine: "m", threadId: "t", thread: null, items: new Map(items.map((i) => [i.id, i])), loading: false, error: null, hasMore: false, loadingOlder: false, seq: 0, commands: null, dirs: new Map() }) as unknown as View;

test("a new page reads transcripts compact", () => {
  assert.equal(emptyState().lod, "compact");
});

test("the level decides which rows the open thread paints", () => {
  const s = emptyState();
  const v = lodView([lodItem("c1", { groupId: "c1" }), lodItem("c2", { groupId: "c1" })]);
  assert.deepEqual(viewRows(s, v).map((r) => r.kind), ["chain"]);
  s.lod = "steps";
  assert.deepEqual(viewRows(s, v).map((r) => r.kind), ["item", "item"]);
});

test("a chain's signature changes when anything under it does", () => {
  const s = emptyState();
  const one = viewRows(s, lodView([lodItem("c1", { groupId: "c1" }), lodItem("c2", { groupId: "c1" })]))[0]!;
  const two = viewRows(s, lodView([lodItem("c1", { groupId: "c1" }), lodItem("c2", { groupId: "c1" }), lodItem("c3", { groupId: "c1" })]))[0]!;
  assert.notEqual(rowSignature(one), rowSignature(two));
});

test("a chain's signature holds still when nothing under it changed", () => {
  const s = emptyState();
  const items = [lodItem("c1", { groupId: "c1" }), lodItem("c2", { groupId: "c1" })];
  assert.equal(rowSignature(viewRows(s, lodView(items))[0]!), rowSignature(viewRows(s, lodView(items))[0]!));
});

test("the sentence a model wrote changes the signature, so the row repaints", () => {
  const s = emptyState();
  const plain = [lodItem("c1", { groupId: "c1" }), lodItem("c2", { groupId: "c1" })];
  const named = [lodItem("c1", { groupId: "c1", groupSummary: "Read the parser" }), lodItem("c2", { groupId: "c1" })];
  assert.notEqual(rowSignature(viewRows(s, lodView(plain))[0]!), rowSignature(viewRows(s, lodView(named))[0]!));
});

test("a tapped row and the row it sits in have different keys", () => {
  const s = emptyState();
  const v = lodView([lodItem("c1", { groupId: "c1" }), lodItem("c2", { groupId: "c1" })]);
  s.toggledRows = new Set(["chain:c1"]);
  const rows = viewRows(s, v);
  assert.deepEqual(rows.map((r) => r.kind), ["chain", "item", "item"]);
  assert.equal(rows[0]!.key, "chain:c1");
  assert.equal(rows[1]!.key, "c1");
});

test("an item's signature follows the daemon's last write of it", () => {
  const s = emptyState();
  s.lod = "steps";
  const a = viewRows(s, lodView([lodItem("c1", { updatedAt: "u1" })]))[0]!;
  const b = viewRows(s, lodView([lodItem("c1", { updatedAt: "u2" })]))[0]!;
  assert.notEqual(rowSignature(a), rowSignature(b));
});

// ---- every picture in a conversation (#172) ---------------------------------

const mediaItem = (over: Record<string, unknown>): TimelineItem =>
  ({ id: `i${Math.random()}`, threadId: "t", turnId: "u", seq: 1, createdAt: "", updatedAt: "", ...over }) as TimelineItem;

test("threadMedia finds pictures in a reply, a drop and a note", () => {
  const items = [
    mediaItem({ kind: "assistant", text: "Here: ![a shot](https://x/a.png)", streaming: false, model: null }),
    mediaItem({ kind: "user", text: "look", attachments: [{ name: "drop.jpg", path: "/w/.covey/threads/t/files/drop.jpg", mimeType: "image/jpeg" }] }),
    mediaItem({ kind: "note", tone: "info", text: "shown", files: [{ name: "clip.mp4", path: "/w/.covey/threads/t/files/clip.mp4", mimeType: "video/mp4" }] }),
  ];
  const found = threadMedia(items);
  assert.deepEqual(found.map((m) => m.kind), ["image", "image", "video"]);
  assert.deepEqual(found.map((m) => m.label), ["a shot", "drop.jpg", "clip.mp4"]);
  assert.equal(found[0]!.source.at, "url");
  assert.equal(found[1]!.source.at, "file");
  // The path fetches the bytes and the name is only what a reader reads. The
  // `/file` route resolves what it is given and refuses anything outside the
  // thread's store, so a bare name there is a picture that will not open.
  assert.deepEqual(found[1]!.source, { at: "file", path: "/w/.covey/threads/t/files/drop.jpg" });
  assert.equal(found[1]!.label, "drop.jpg");
});

test("threadMedia skips a file with no path, which it cannot fetch", () => {
  const found = threadMedia([
    mediaItem({ kind: "user", text: "", attachments: [{ name: "nopath.png", mimeType: "image/png" }] }),
  ]);
  assert.equal(found.length, 0);
});

test("threadMedia reads a bare URL and GitHub's own img tag", () => {
  const found = threadMedia([
    mediaItem({ kind: "assistant", text: "https://x/demo.mp4", streaming: false, model: null }),
    mediaItem({ kind: "assistant", text: '<img src="https://x/b.png" alt="b">', streaming: false, model: null }),
  ]);
  assert.deepEqual(found.map((m) => m.kind), ["video", "image"]);
});

test("threadMedia counts one picture once, however often it is re-sent", () => {
  // A streaming reply re-sends its own text, and a note can name a file a
  // message already carried. A thumb strip must not grow while nothing happens.
  const text = "![a](https://x/a.png)";
  const found = threadMedia([
    mediaItem({ kind: "assistant", text, streaming: true, model: null }),
    mediaItem({ kind: "assistant", text, streaming: false, model: null }),
  ]);
  assert.equal(found.length, 1);
});

test("threadMedia ignores a link that is not media", () => {
  const found = threadMedia([
    mediaItem({ kind: "assistant", text: "See https://example.com/page and https://x/notes.txt", streaming: false, model: null }),
  ]);
  assert.equal(found.length, 0);
});

// ---- the threads covey hides, on the phone ----------------------------------

test("a hidden thread is off the list until the reader asks, and never when it needs them", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  const ids = () => projectRows(s).flatMap((r) => r.threads.map((x) => x.thread.id)).sort();
  const withReviewer = (over: Partial<Thread>) => applyShellSnapshot(box, snap("box", [project("p1", "covey")], [
    thread("author", "p1"),
    thread("rev", "p1", { hidden: true, origin: { by: "agent", parentThreadId: "author" }, ...over }),
  ]));

  withReviewer({});
  assert.deepEqual(ids(), ["author"], "the reviewer is not a row");
  assert.equal(projectRows(s)[0]!.threads.length, 1, "and the row's own count agrees with what it shows");

  s.showHidden = true;
  assert.deepEqual(ids(), ["author", "rev"]);

  // The rule that makes hiding safe: a reviewer blocked on an approval is
  // painted whatever the switch says, because nobody else is watching it.
  s.showHidden = false;
  withReviewer({ pendingApprovals: 1 });
  assert.deepEqual(ids(), ["author", "rev"]);
  withReviewer({ status: "error" });
  assert.deepEqual(ids(), ["author", "rev"]);
});

test("a thread sitting still under review does not read as idle", () => {
  // The reviewers are hidden, so this line is the one place the reader sees the
  // loop running. Without it the thread said "idle" for the whole review.
  const reviewing = (...states: ReviewerState[]) => thread("t", "p1", {
    watch: {
      number: 7, state: "watching", reason: null, merge: "manual", mergeMethod: "merge", rounds: 0, maxRounds: 3,
      quiet: 0, startedAt: "", polledAt: null, endedAt: null, error: null,
      cursor: { head: null, checks: null, conflict: null, mergeTried: null, reviews: [], comments: [] },
      review: { required: states.length, reviewers: states.map((state, i) => ({ threadId: `r${i}`, index: i + 1, state, note: null, startedAt: "", decidedAt: null })) },
    },
  } as Partial<Thread>);
  assert.equal(threadStatusLabel(reviewing("reviewing")), "under review");
  assert.equal(threadStatusLabel(reviewing("reviewing", "reviewing")), "under review · 2 reviewers");
  assert.equal(threadStatusLabel(reviewing("changesRequested")), "under review", "it is waiting on the author: the loop is live");
  assert.equal(threadStatusLabel(reviewing("signedOff")), "idle", "the review is over");
  assert.equal(threadStatusLabel(thread("t", "p1")), "idle");
  // Anything the reader has to act on is the nearer answer.
  assert.equal(threadStatusLabel({ ...reviewing("reviewing"), pendingApprovals: 1 }), "needs approval");
  assert.equal(threadStatusLabel({ ...reviewing("reviewing"), status: "error", lastError: null }), "error");
  // The dot says the same thing as the line beside it. A green `done` dot on a
  // thread the line calls "under review" is the mark of a thread the reader can
  // pick up, on one they cannot.
  const ended = { turnId: "x", state: "completed" as const, startedAt: "", completedAt: "" };
  assert.equal(threadTone({ ...reviewing("reviewing"), latestTurn: ended }), "idle");
  assert.equal(threadTone({ ...reviewing("changesRequested"), latestTurn: ended }), "idle");
  assert.equal(threadTone({ ...reviewing("signedOff"), latestTurn: ended }), "done", "the review is over");
  assert.equal(threadTone({ ...thread("t", "p1"), latestTurn: ended }), "done");
});

/**
 * A thread asleep on a timer it set. The page says it in the words
 * `timerLine` gives every client, and the dot goes grey: `idle` about a thread
 * covey will wake in seven minutes is the word that reads as stalled, and a
 * green `done` dot on it is the mark of a thread the reader can pick up.
 */
test("a thread on a timer says so, with how long is left, and is not called done", () => {
  const ended = { turnId: "x", state: "completed" as const, startedAt: "", completedAt: "" };
  const timer = (over: Partial<NonNullable<Thread["timer"]>> = {}) => ({
    note: null, lengthMs: 600_000, setAt: new Date(Date.now() - 180_000).toISOString(),
    dueAt: new Date(Date.now() + 420_000).toISOString(), firedAt: null, round: 1, ...over,
  });
  const sleeping = { ...thread("t", "p1"), latestTurn: ended, timer: timer() };
  assert.equal(threadStatusLabel(sleeping), "on a timer · 7m left");
  assert.equal(threadStatusLabel({ ...sleeping, timer: timer({ note: "the deploy" }) }), "on a timer · 7m left · the deploy");
  assert.equal(threadTone(sleeping), "timer");
  // A timer that has already fired is not one that runs: the thread is the
  // reader's again, and the row says what it said before timers existed.
  const fired = { ...sleeping, timer: timer({ firedAt: new Date().toISOString() }) };
  assert.equal(threadStatusLabel(fired), "idle");
  assert.equal(threadTone(fired), "done");
  // Anything the reader has to act on is the nearer answer, and work in front
  // of a timer is the thread's own.
  assert.equal(threadStatusLabel({ ...sleeping, pendingApprovals: 1 }), "needs approval");
  assert.equal(threadStatusLabel({ ...sleeping, latestTurn: { ...ended, state: "running" } }), "working");
  assert.equal(threadTone({ ...sleeping, latestTurn: { ...ended, state: "running" } }), "busy");
});

/**
 * A thread held on the plan's usage limit. The page says it in the words
 * `limitLine` gives every client, and the dot is the timer's grey rather than
 * the red of a failure: the turn did fail, and covey is coming back to it, and
 * a red row on a thread nobody has to touch is what this feature exists to
 * stop.
 */
test("a thread held on the usage limit says so, and never reads as a failure", () => {
  const died = { turnId: "x", state: "error" as const, startedAt: "", completedAt: "" };
  const usageLimit = (over: Partial<NonNullable<Thread["usageLimit"]>> = {}) => ({
    message: "You've hit your session limit · resets 12:10am (UTC)", turnId: "x",
    setAt: new Date(Date.now() - 180_000).toISOString(),
    dueAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
    resetsAt: new Date(Date.now() + 8 * 3_600_000 - 60_000).toISOString(),
    firedAt: null, round: 1, ...over,
  });
  const held = { ...thread("t", "p1"), latestTurn: died, lastError: "You've hit your session limit · resets 12:10am (UTC)", usageLimit: usageLimit() };
  // The reset is a clock on the device's own zone, never the daemon's, and the
  // retry is a span: `limitLine` holds the words and `limit.test.ts` the zones.
  assert.match(threadStatusLabel(held), /^session limit · resets .+ · covey retries in 8h$/);
  assert.equal(threadTone(held), "timer");
  // Once covey has sent the work again the row is an ordinary one, and a
  // failure covey has given up on is a failure again.
  const fired = { ...held, usageLimit: usageLimit({ firedAt: new Date().toISOString() }) };
  assert.equal(threadTone(fired), "error");
  assert.equal(threadStatusLabel({ ...held, usageLimit: null }), "error: You've hit your session limit · resets 12:10am (UTC)");
  // Anything the reader has to act on is the nearer answer.
  assert.equal(threadStatusLabel({ ...held, pendingApprovals: 1 }), "needs approval");
  assert.equal(threadStatusLabel({ ...held, latestTurn: { ...died, state: "running" } }), "working");
});

test("an app build says which step it is on, and what came out", () => {
  const step = (name: UpdateStep["name"], status: UpdateStep["status"]): UpdateStep =>
    ({ name, label: name, command: name, status, output: "", exitCode: null });
  const run = (over: Partial<AppBuildRun>): AppBuildRun => ({
    id: "b1", machineId: "m1", state: "running",
    steps: [step("install", "ok"), step("prebuild", "running"), step("apk", "pending")],
    startedAt: "", finishedAt: null, error: null, built: null, ...over,
  });

  assert.equal(appBuildLabel(null), "", "no build, no line");
  assert.equal(appBuildLabel(run({})), "writing the native project…");
  // Tens of minutes with nothing on the screen is what makes a reader press the
  // button again, so the long step says it is the long one.
  assert.match(appBuildLabel(run({ steps: [step("apk", "running")] })), /tens of minutes/);
  // A run whose steps are all done but whose state has not landed yet still
  // has a word: no step is running, and "building…" is true of all of them.
  assert.equal(appBuildLabel(run({ steps: [step("apk", "ok")] })), "building…");
  assert.equal(
    appBuildLabel(run({ state: "succeeded", built: { version: "0.4.0", builtAt: "", bytes: 1 } })),
    "built covey 0.4.0",
    "the version is the whole question: is this one worth installing",
  );
  assert.equal(appBuildLabel(run({ state: "failed", error: "no JDK" })), "the build failed: no JDK");
  // A failure the daemon could not name still reads as a failure rather than
  // as an empty line, which is what a reader would take for "nothing happened".
  assert.match(appBuildLabel(run({ state: "failed", error: null })), /^the build failed: /);
});

test("the covey chat is no project row, and the title finds it, the page's own fleet first (#247)", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  const work = addMachine(s, "ws://work:3790", "work");
  const chat = (id: string): Project => ({ ...project(id, "covey"), kind: "local", localId: ".covey" });
  applyShellSnapshot(box, snap("box", [project("a", "alpha")], [thread("t", "a")]));
  applyShellSnapshot(work, snap("work", [chat("wc")], [thread("w-chat", "wc")], "work"));
  box.conn = "connected"; work.conn = "connected";
  assert.deepEqual(projectRows(s).map((r) => r.title), ["alpha"], "the chat's project is not a row, and its thread goes with it");
  // The covey chat reaches every fleet, so the one there is is the one that opens.
  assert.equal(chatFleet(s), "covey");
  assert.equal(chatThread(s)?.thread.id, "w-chat");

  applyShellSnapshot(box, snap("box", [project("a", "alpha"), chat("bc")], [thread("t", "a"), thread("b-chat", "bc", { lastMessageAt: "2026-09-22T00:00:00Z" })]));
  assert.deepEqual(chatThread(s)?.thread.id, "b-chat");
  assert.deepEqual(projectRows(s).flatMap((r) => r.threads.map((t) => t.thread.id)), ["t"]);
});

test("a tap on a project or a fleet opens its chat, or asks where it starts", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  const pi = addMachine(s, "ws://pi:3790", "pi");
  const own = (id: string) => ({ ...project(id, "alpha"), repositoryIdentity: "github.com/me/alpha" });
  applyShellSnapshot(box, snap("box", [own("a-box")], []));
  applyShellSnapshot(pi, snap("pi", [own("a-pi")], []));
  box.conn = "connected"; pi.conn = "connected";
  const at = `project:${projectRows(s)[0]!.key}` as const;
  assert.deepEqual(chatStep(s, at), { kind: "choose" });
  assert.equal(chatChoice(s, at), null, "nothing is asked before the tap");
  s.choosing = chatChoosing(at);
  assert.deepEqual(chatChoice(s, at), { title: "Start the chat of alpha on", keys: ["ws://box:3790", "ws://pi:3790"] });
  assert.equal(chatChoice(s, "covey"), null, "and only for the chat the reader tapped");
  const ask = chatStep(s, at, "ws://pi:3790");
  assert.ok(ask.kind === "ask" && ask.machine === "ws://pi:3790" && ask.scope.level === "project");

  const talk: Project = { ...project("cp", "alpha"), kind: "local", localId: ".covey-project-a-pi", chatOf: "a-pi" };
  applyShellSnapshot(pi, snap("pi", [own("a-pi"), talk], [thread("talk", "cp")]));
  assert.deepEqual(chatStep(s, at), { kind: "thread", machine: "ws://pi:3790", threadId: "talk" });
  assert.deepEqual(projectRows(s).map((r) => [r.title, r.threads.length]), [["alpha", 0]], "the chat is no row and no thread of the project");
  assert.equal(chatThread(s), null, "nor is it the covey chat");
  assert.deepEqual(chatStep(s, "fleet:covey"), { kind: "choose" });
  assert.equal(chatStep(s, "project:gone").kind, "error");
});

test("a thread whose request its supervisor holds is at work, not waiting on the reader (#54)", () => {
  const routed = thread("t", "a", { status: "waiting", routedAsks: 1, latestTurn: { turnId: "x", state: "running", startedAt: "", completedAt: null } });
  assert.equal(threadTone(routed), "busy");
  assert.equal(threadStatusLabel(routed), "asked the thread that spawned it");
  // Once it escalates, the request counts for the reader again.
  const escalated = { ...routed, pendingApprovals: 1 };
  assert.equal(threadTone(escalated), "waiting");
  assert.equal(threadStatusLabel(escalated), "needs approval");
});

// ---------------------------------------------------------------------------
// The desktop layout (#342)
// ---------------------------------------------------------------------------

const anItem = (): ItemView => ({ machine: "ws://box:3790", projectId: "p", number: 3, item: null, loading: true, error: null, busy: false, draft: "" });

test("the narrow layout shows one screen: an item, else the settings, else the thread, else the list", () => {
  const s = emptyState();
  assert.deepEqual(layoutOf(s), { list: true, main: null, listSettings: false, listPanels: undefined });
  s.showAddresses = true;
  assert.deepEqual(layoutOf(s), { list: true, main: null, listSettings: true, listPanels: undefined });
  s.showAddresses = false;
  s.view = openView(s, "ws://box:3790", "t1");
  assert.deepEqual(layoutOf(s), { list: false, main: "thread", listSettings: false, listPanels: undefined });
  s.item = anItem();
  assert.equal(layoutOf(s).main, "item");
  assert.equal(layoutOf(s).list, false);
});

test("the wide layout always shows the list, with the sidebar panels only, and the main pane beside it", () => {
  const s = emptyState();
  s.wide = true;
  assert.deepEqual(layoutOf(s), { list: true, main: "summary", listSettings: false, listPanels: "sidebar" });
  s.view = openView(s, "ws://box:3790", "t1");
  assert.equal(layoutOf(s).main, "thread");
  // The settings page goes over the thread, and the thread stays open under it.
  s.showAddresses = true;
  assert.equal(layoutOf(s).main, "settings");
  assert.equal(layoutOf(s).listSettings, false);
  s.item = anItem();
  assert.equal(layoutOf(s).main, "item");
  assert.equal(layoutOf(s).list, true);
});

test("a hidden sidebar hides beside an open screen, and never when nothing is open", () => {
  const s = emptyState();
  s.wide = true;
  s.layout.sidebarHidden = true;
  // Nothing is open: the list is the only way to open a thread, so it stays.
  assert.equal(layoutOf(s).list, true);
  assert.equal(layoutOf(s).main, "summary");
  s.view = openView(s, "ws://box:3790", "t1");
  assert.deepEqual(layoutOf(s), { list: false, main: "thread", listSettings: false, listPanels: "sidebar" });
  s.showAddresses = true;
  assert.equal(layoutOf(s).list, false);
  s.item = anItem();
  assert.equal(layoutOf(s).list, false);
  // The narrow layout does not read the preference.
  s.wide = false;
  s.item = null;
  s.showAddresses = false;
  assert.equal(layoutOf(s).main, "thread");
});

test("the layout defaults to a sidebar from 700 px, at the automatic width, shown", () => {
  assert.equal(WIDE_MIN_PX, 700);
  assert.deepEqual(DEFAULT_LAYOUT, { wideFrom: 700, sidebarPx: null, sidebarHidden: false });
  assert.deepEqual(emptyState().layout, DEFAULT_LAYOUT);
  // A fresh device, a broken value and a value of the wrong shape all read as the default.
  for (const raw of [null, "", "not json", "[]", "42", "{}"]) assert.deepEqual(readLayoutPrefs(raw), DEFAULT_LAYOUT, String(raw));
});

test("the kept layout reads back, and a value out of range gives the default for that field alone", () => {
  assert.deepEqual(readLayoutPrefs(JSON.stringify({ wideFrom: 1024, sidebarPx: 360, sidebarHidden: true })), { wideFrom: 1024, sidebarPx: 360, sidebarHidden: true });
  // Never: the phone layout at every width.
  assert.equal(readLayoutPrefs(JSON.stringify({ wideFrom: null })).wideFrom, null);
  assert.deepEqual(readLayoutPrefs(JSON.stringify({ wideFrom: 10, sidebarPx: 9000, sidebarHidden: "yes" })), DEFAULT_LAYOUT);
  assert.equal(readLayoutPrefs(JSON.stringify({ wideFrom: "900" })).wideFrom, 700);
  assert.equal(readLayoutPrefs(JSON.stringify({ sidebarPx: 150 })).sidebarPx, null);
  assert.equal(readLayoutPrefs(JSON.stringify({ sidebarPx: 251.6 })).sidebarPx, 252);
});

test("the automatic sidebar keeps most of a narrow window for the transcript", () => {
  assert.equal(autoSidebarPx(700), 240);
  assert.equal(autoSidebarPx(899), 240);
  assert.equal(autoSidebarPx(900), 280);
  assert.equal(autoSidebarPx(1279), 280);
  assert.equal(autoSidebarPx(1280), 320);
});

test("the layout note says what the numbers mean at this window width", () => {
  assert.equal(layoutNote(DEFAULT_LAYOUT, 720), "This window is 720 px wide, so the sidebar shows, 240 px wide.");
  assert.equal(layoutNote({ ...DEFAULT_LAYOUT, sidebarHidden: true }, 720), "This window is 720 px wide, so the sidebar shows, 240 px wide. It is hidden beside an open thread.");
  assert.equal(layoutNote({ ...DEFAULT_LAYOUT, sidebarPx: 400 }, 1600), "This window is 1600 px wide, so the sidebar shows, 400 px wide.");
  assert.equal(layoutNote(DEFAULT_LAYOUT, 600), "This window is 600 px wide, so the page shows one screen at a time. The sidebar shows from 700 px.");
  assert.equal(layoutNote({ ...DEFAULT_LAYOUT, wideFrom: null }, 1600), "This window is 1600 px wide. The page shows one screen at a time at every width.");
});

test("the settings page has a route of its own", () => {
  assert.equal(isSettingsHash(SETTINGS_HASH), true);
  assert.equal(isSettingsHash("#/settingsx"), false);
  assert.equal(isSettingsHash(""), false);
  // No screen reads the settings route as its own.
  assert.equal(routeOf(SETTINGS_HASH), null);
});

test("alt+up and alt+down walk the threads in the order of the list, skip a folded project, and stop at each end", () => {
  const s = emptyState();
  const box = addMachine(s, "ws://box:3790", "box", true);
  applyShellSnapshot(box, snap("box", [project("a", "alpha"), project("b", "beta")], [
    thread("a1", "a", { lastMessageAt: "2026-09-21T00:00:00Z" }),
    thread("a2", "a", { lastMessageAt: "2026-09-20T00:00:00Z" }),
    thread("b1", "b"),
  ]));
  const order = projectRows(s).flatMap((r) => r.threads.map((t) => t.thread.id));
  assert.deepEqual(order, ["a1", "a2", "b1"]);
  // Nothing open: down is the first thread, up is the last.
  assert.equal(neighbourThread(s, 1)?.thread.id, "a1");
  assert.equal(neighbourThread(s, -1)?.thread.id, "b1");
  s.view = openView(s, box.key, "a2");
  assert.equal(neighbourThread(s, 1)?.thread.id, "b1");
  assert.equal(neighbourThread(s, -1)?.thread.id, "a1");
  s.view = openView(s, box.key, "b1");
  assert.equal(neighbourThread(s, 1), null);
  // A folded project's threads are not stops.
  s.folded.add(projectRows(s).find((r) => r.title === "alpha")!.key);
  s.view = openView(s, box.key, "b1");
  assert.equal(neighbourThread(s, -1), null);
});
