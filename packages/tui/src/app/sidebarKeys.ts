import { type SidebarRow, threadGroupKey, runKey, fleetRowKey, projectsArchiveKey, archiveKey, machinesKey, poolMachines, machineLabel, type PickOption } from "../store.js";
import { DEFAULT_FLEET } from "@covey/client";
import type { AppCtx, AppKey } from "./model.js";
import { activateRow } from "./palette.js";
import { addProject, changeBase, makeGit, moveThread, newThread } from "./projects.js";
import { openSecrets } from "./secrets.js";

// The group a row heads, when it heads one, and whether that kind of group
// is open before anyone touches it (#69). The default travels with the key.
function groupOf(r: SidebarRow): { key: string; dflt: boolean } | null {
  return r.kind === "thread" && r.group ? { key: threadGroupKey(r.machine, r.thread!.id), dflt: true }
    : r.kind === "run" ? { key: runKey(r.machine, r.run!.id), dflt: true }
    // A fleet is open unless the reader furled it, the way a run is: what is
    // inside it is the work, and the work is what the sidebar is for.
    : r.kind === "fleet" ? { key: fleetRowKey(r.fleet!), dflt: true }
    // An archived project is one row, so it has nothing to unfurl.
    : r.kind === "project" && !r.archived ? { key: r.groupKey!, dflt: true }
    : null;
}

export function handleSidebarKey(app: AppCtx, input: string, key: AppKey) {
  const { cursor, moveCursor, rows, store } = app;
  const row = rows[cursor];
  if (key.upArrow || input === "k") return moveCursor(-1);
  if (key.downArrow || input === "j") return moveCursor(1);
  if (key.pageUp) return moveCursor(-10);
  if (key.pageDown) return moveCursor(10);
  if (input === "?") return store.setOverlay({ kind: "help" });
  if (!row) return;
  if (key.return || input === "l" || key.rightArrow) {
    // → unfurls a furled group, the way it unfurls a project. enter always
    // opens the row — the thread, or the run's panel — and so does a click:
    // a click on a thread row has always meant "open this conversation", and
    // the row that most wants clicking is the one that dispatched everything
    // below it (#69). A run had only the second half of this rule: ← furled
    // it and → opened its panel, so a run the operator closed could not be
    // opened again from the sidebar at all.
    const g = !key.return ? groupOf(row) : null;
    if (g && !store.isExpanded(g.key, g.dflt)) return store.toggleExpanded(g.key, g.dflt);
    // On an open fleet or project → does nothing: enter opens its chat, and an
    // arrow key that opened a conversation would surprise a reader who folds.
    if (g && (row.kind === "fleet" || row.kind === "project")) return;
    return activateRow(app, row);
  }
  if (input === "h" || key.leftArrow) return sidebarLeft(app, row);
  if (sidebarCommandKey(app, input, row)) return;
  if (input === "x" && row.kind === "project") return archiveProjectKey(app, row);
  // Flip who merges the thread's pull request. A person who has looked at
  // the change and wants it landed presses this once.
  if (input === "M" && row.kind === "thread" && row.thread!.watch?.state === "watching") return void store.threadCommand({ type: "thread.setMerge", threadId: row.thread!.id, merge: row.thread!.watch!.merge === "auto" ? "manual" : "auto" }, row.machine);
  if (input === "D" && row.kind === "thread") return deleteThreadKey(app, row);
  if (input === "D" && row.kind === "project") return removeProjectKey(app, row);
}

/** Handles ← and h: it furls the group the cursor is in, or moves the cursor out to the parent row. */
function sidebarLeft(app: AppCtx, row: SidebarRow): void {
  const { rows, setCursorKey, store } = app;
  if (leftFromSection(app, row)) return;
  if (leftFromRun(app, row)) return;
  if (row.kind === "thread") {
    // An unfurled group furls. A child has no group of its own, so left
    // moves to its parent — which is where the group's furl lives, so a
    // second left furls the group you were just inside. That is the tree
    // idiom, and it makes ←← the way out of a group from any row in it.
    const g = groupOf(row);
    if (g && store.isExpanded(g.key, g.dflt)) { store.toggleExpanded(g.key, g.dflt); return; }
    const parent = row.thread!.origin?.parentThreadId;
    const at = parent ? rows.findIndex((r) => r.kind === "thread" && r.machine === row.machine && r.thread!.id === parent) : -1;
    if (at >= 0) { setCursorKey(rows[at]!.key); return; }
  }
  if (row.groupKey) {
    if (store.isExpanded(row.groupKey)) { store.toggleExpanded(row.groupKey); return; }
    // A furled project: ← walks out to the fleet above it, the way it
    // walks a child thread out to its parent.
    if (row.kind === "project" && row.fleet) { const at = rows.findIndex((r) => r.kind === "fleet" && r.fleet === row.fleet); if (at >= 0) setCursorKey(rows[at]!.key); }
  }
}

/** Handles ← on a row of a section: the archived projects, the archived folder, the machines, or a fleet. Returns true when the row is one of those. */
function leftFromSection(app: AppCtx, row: SidebarRow): boolean {
  const { rows, setCursorKey, store } = app;
  // Inside the archived-projects section, left furls the section, from the
  // heading and from any project row in it. An archived project holds no
  // rows of its own, so there is no second step: furling the section takes
  // the project row away with it, and `cursorIndex` puts the cursor on
  // whatever stands where it was — which is the section itself.
  if (row.kind === "archivedProjects" || (row.kind === "project" && row.archived)) {
    const k = projectsArchiveKey(row.fleet ?? DEFAULT_FLEET);
    if (store.isExpanded(k, false)) store.toggleExpanded(k, false);
    return true;
  }
  // Inside the archived folder, left folds the folder rather than the
  // project the thread happens to belong to.
  if (row.archived) { const k = archiveKey(row.groupKey!); if (store.isExpanded(k, false)) store.toggleExpanded(k, false); return true; }
  if (row.kind === "machine" || row.kind === "machines") {
    const k = machinesKey(row.fleet ?? DEFAULT_FLEET);
    if (store.isExpanded(k)) { store.toggleExpanded(k); return true; }
    // A furled machines section: ← leaves the fleet, which is the row it
    // sits under, so ←← is the way out of a fleet from any row in it.
    if (row.fleet) { const at = rows.findIndex((r) => r.kind === "fleet" && r.fleet === row.fleet); if (at >= 0) { setCursorKey(rows[at]!.key); return true; } }
    return true;
  }
  if (row.kind === "fleet") { const k = fleetRowKey(row.fleet!); if (store.isExpanded(k, true)) store.toggleExpanded(k, true); return true; }
  return false;
}

/** Handles ← on a run row or a member row. Returns true when the row is one of those. */
function leftFromRun(app: AppCtx, row: SidebarRow): boolean {
  const { rows, setCursorKey, store } = app;
  // A member row carries its run too, so the kinds are told apart here: a
  // member's parent is the run it is in, and a run's is the thread that
  // asked for it. One ← that walked a member all the way out to the thread
  // would skip the run row painted directly above it.
  if (row.kind === "member") {
    const k = runKey(row.machine, row.run!.id);
    if (store.isExpanded(k)) { store.toggleExpanded(k); return true; }
    // Furled, and this member is painted because it needs a person: the
    // cursor moves to the run, which is where the fold lives.
    const at = rows.findIndex((r) => r.kind === "run" && r.machine === row.machine && r.run!.id === row.run!.id);
    if (at >= 0) setCursorKey(rows[at]!.key);
    return true;
  }
  if (row.kind === "run") {
    const k = runKey(row.machine, row.run!.id);
    if (store.isExpanded(k)) { store.toggleExpanded(k); return true; }
    // A furled run under the thread that asked for it: left moves to that
    // thread, the way it moves from a child thread to its parent, so ←←
    // is the way out of a run from any row inside it.
    //
    // Only to the thread it is really painted under. A run whose parent is
    // archived, or in another project, sits under its project instead, and
    // the thread it names may still have a row somewhere else on the
    // machine — inside the Archived folder, or in another project's
    // subtree. ← must not jump the cursor out of the subtree it is in.
    const parent = row.run!.parentThreadId;
    const at = parent ? rows.findIndex((r) => r.kind === "thread" && r.machine === row.machine
      && r.projectId === row.projectId && !r.archived && r.depth < row.depth && r.thread!.id === parent) : -1;
    if (at >= 0) setCursorKey(rows[at]!.key);
    return true;
  }
  return false;
}

/** Handles the command keys n, a, d, m, r, b, g, e, and x on a thread. Returns true when it handled the key. */
function sidebarCommandKey(app: AppCtx, input: string, row: SidebarRow): boolean {
  const { openInput, state, store } = app;
  if (input === "n") {
    if (!row.projectId) return true;
    // Covey never puts new work inside a fold the reader is not in: a thread
    // made in an archived project would be invisible the moment the section
    // closed. Working in a project is what brings it back.
    const pool = row.kind === "project" && row.archived ? row.pool ?? [] : null;
    void (async () => {
      if (pool) await store.archiveProject(pool, false);
      await newThread(app, row.machine, row.projectId!);
    })();
    return true;
  }
  if (input === "a") { addProject(app); return true; }
  if (input === "d" && state.view) { void store.toggleDiff(); return true; }
  if (input === "m" && row.kind === "thread") { moveThread(app); return true; }
  if (input === "r" && row.kind === "thread") { openInput("Rename thread", (v) => { store.setOverlay(null); void store.threadCommand({ type: "thread.rename", threadId: row.thread!.id, title: v }, row.machine); }, row.thread!.title); return true; }
  // A project's name starts as the repository's and is the reader's to
  // change. Each machine of the pool holds its own row, so the name goes to
  // every one of them.
  if (input === "r" && row.kind === "project") { openInput("Rename project", (v) => { store.setOverlay(null); if (v.trim()) void store.renameProject(row.pool ?? [], v.trim()); }, row.project!.title); return true; }
  // The branch the project's threads start from and its pull requests target.
  if (input === "b" && row.kind === "project") { changeBase(app, row); return true; }
  // A local project becomes a repository project, so the loop applies to it.
  if (input === "g" && row.kind === "project") { makeGit(app, row); return true; }
  // The environment the threads of a project work in, or one thread's own.
  // The values go to the daemon and never come back (#126).
  if (input === "e" && (row.kind === "project" || row.kind === "thread")) { openSecrets(app, row); return true; }
  if (input === "x" && row.kind === "thread") { void store.threadCommand({ type: "thread.archive", threadId: row.thread!.id, archived: !row.thread!.archivedAt }, row.machine); return true; }
  return false;
}

/** Handles x on a project row: it brings an archived project back, or asks before it archives one. */
function archiveProjectKey(app: AppCtx, row: SidebarRow): void {
  const { openPick, store } = app;
  const pool = row.pool ?? [];
  // Bringing one back needs no question: it puts a row on the screen, and
  // the reader is looking at the row they pressed. Putting one away takes
  // a subtree off the screen, so it asks — and the question says what
  // archiving is *not*, because the key beside it deletes.
  if (row.archived) return void store.archiveProject(pool, false);
  // What the row already knows, summed once by `sidebarRows`: how much is
  // in the project, and whether any of it is moving. A reader about to put
  // forty threads behind a fold is owed both — and the hint is the one
  // line of room there is, so the moving work wins it. That is the one
  // thing the word "archive" might be read as promising and does not: a
  // turn that is running goes on running.
  const held = row.count ? `${row.count} thread${row.count === 1 ? "" : "s"}` : "";
  const machines = poolMachines(pool);
  return openPick(`Archive "${row.project!.title}"?`, [
    { id: "no", label: "Cancel" },
    {
      id: "yes",
      label: "Archive — it moves to ARCHIVED; nothing is deleted",
      hint: row.busy || row.waiting ? "work in it keeps running"
        : machines > 1 ? `${machines} machines` : held || "x there brings it back",
    },
  ], (id) => {
    store.setOverlay(null);
    if (id === "yes") void store.archiveProject(pool, true);
  });
}

/** Handles D on a thread row: it asks before it deletes the thread. */
function deleteThreadKey(app: AppCtx, row: SidebarRow): void {
  const { openPick, store } = app;
  return openPick(`Delete "${row.thread!.title}"?`, [{ id: "no", label: "Cancel" }, { id: "yes", label: "Delete thread and its transcript" }], (id) => { store.setOverlay(null); if (id === "yes") void store.threadCommand({ type: "thread.delete", threadId: row.thread!.id }, row.machine); });
}

/** Handles D on a project row: it asks from which machines of the pool to remove the project. */
function removeProjectKey(app: AppCtx, row: SidebarRow): void {
  const { openPick, state, store } = app;
  // From one machine of the pool, or from all of them. The clone stays on
  // disk either way; the rows and the threads go.
  const pool = row.pool ?? [];
  const name = (k: string) => machineLabel(state, k);
  // The chat of the project goes with it, so the label says so where there is one.
  const chat = (xs: typeof pool) => xs.some((x) => [...(state.machines.get(x.machine)?.projects.values() ?? [])].some((p) => p.chatOf === x.projectId));
  // A machine key is a URL, so it can never read as `no` or `all`.
  const opts: PickOption[] = [
    { id: "no", label: "Cancel" },
    ...(pool.length > 1 ? [{ id: "all", label: `Remove from every machine (${poolMachines(pool)}) and delete its threads${chat(pool) ? " and its chat" : ""}` }] : []),
    // A machine that holds the repository twice, as a clone and as a
    // checkout from before, gets a row for each, named by kind.
    ...pool.map((x) => {
      const twice = pool.filter((y) => y.machine === x.machine).length > 1;
      const what = twice ? ` (${x.project.kind === "clone" ? "the clone" : "your checkout"})` : "";
      return { id: `${x.machine}\n${x.projectId}`, label: pool.length > 1 ? `Remove from ${name(x.machine)}${what} and delete its threads${chat([x]) ? " and its chat" : ""} there` : chat([x]) ? "Remove project, all its threads and its chat" : "Remove project and all its threads", hint: name(x.machine) };
    }),
  ];
  return openPick(`Remove project "${row.project!.title}"?`, opts, (id) => {
    store.setOverlay(null);
    if (id === "no") return;
    const targets = id === "all" ? pool : pool.filter((x) => `${x.machine}\n${x.projectId}` === id);
    for (const x of targets) void store.removeFromPool(x.machine, x.projectId);
  });
}
