import { moveChatRow, openChatRow } from "./chat.js";
import { failedSendOf, type PickOption, type SidebarRow, fleetRowKey, machineLabel, machinesKey, archiveKey, projectsArchiveKey } from "../store.js";
import { modelSourceLabel, DEFAULT_FLEET } from "@covey/client";
import { truncate } from "../lines.js";
import { LOD_LABEL, type PermissionMode } from "@covey/protocol";
import { themeFor } from "../theme.js";
import { PERMISSION_CYCLE } from "./shared.js";
import { issueUrl, webUrl } from "../links.js";
import type { AppCtx } from "./model.js";
import { askToContinue, editSend } from "./composer.js";
import { modelNow, modelSubject, modelSubjectName, openModelFlow } from "./models.js";
import { addProject, addToPool, moveThread, newThread } from "./projects.js";
import { openRewind } from "./keys.js";
import { openLink } from "./pointer.js";
import { projectSecrets } from "./secrets.js";
import { startRun } from "./runs.js";
import { lodPick, machinePanel, settingsPanel, updateClient } from "./settings.js";
import { askMachine, contextFleet, fleetPanel, newFleet, pickFleet } from "./fleets.js";
import { setupMachine } from "./setup.js";

type PaletteThread = NonNullable<AppCtx["state"]["view"]>["thread"] | undefined;
type PaletteSubject = ReturnType<typeof modelSubject>;

export function palette(app: AppCtx) {
  const { openPick, state } = app;
  const t = state.view?.thread;
  // The models of the machine the open thread runs on. A thread on a Pi and
  // a thread on a laptop may be offered different lists, because the two
  // machines may run different Claude Codes.
  const ms = modelSubject(app);
  const now = ms ? modelNow(app, ms) : null;
  const modelRow: PickOption | null = ms && now ? { id: "model", label: `Model for ${modelSubjectName(app, ms)}: ${now.name}`, hint: modelSourceLabel(now.from) } : null;
  // The machines the client stopped dialling: the retry row counts them, and the retry pick dials them again.
  const offline = state.order.filter((k) => state.machines.get(k)?.conn === "offline");
  const opts = paletteOptions(app, t, modelRow, offline);
  openPick("Commands", opts, (id) => runPaletteCommand(app, id, t, ms, offline));
}

/** Builds the rows of the command palette, in the order the reader sees them. */
function paletteOptions(app: AppCtx, t: PaletteThread, modelRow: PickOption | null, offline: string[]): PickOption[] {
  const { contextProject, state, store } = app;
  const opts: PickOption[] = [];
  // A message that did not send comes before the rows of its thread.
  if (failedSendOf(state)) opts.push({ id: "retrysend", label: "Send the message that did not send again", hint: "ctrl+r" }, { id: "editsend", label: "Edit the message that did not send" });
  const on = state.view && store.continueOn();
  if (on) opts.push({ id: "continue", label: `Continue this conversation on ${machineLabel(state, on)}`, hint: `${machineLabel(state, state.view!.machine)} is away` });
  if (t) opts.push(...threadOptions(t, modelRow));
  if (!t && modelRow) opts.push(modelRow);
  opts.push({ id: "new", label: "New thread — in its own worktree", hint: "n" });
  opts.push({ id: "addproject", label: "Add project — pick a repository, make one, or give a URL; then the machines", hint: "a" });
  if (contextProject) opts.push({ id: "pooladd", label: "Add a machine to this project — clone it there too" });
  // The secrets panel has one other face, `e` on a project row, and a reader
  // has to remember the key to find it. The words a reader might type for it
  // are the row's `keywords`; the hint teaches the key for next time.
  //
  // Not `tokens`, though an API token is a secret: the usage row *paints*
  // that word and this row would take the cursor off it, and a word a row
  // shows losing to a word nothing shows is the one way this reads as a bug.
  opts.push({
    id: "env",
    label: "Environment — the secrets this project's threads read",
    hint: contextProject ? "e on a project row" : "select a project first",
    keywords: ["environment", "variables", "env", "keys", "api keys", "credentials", "dotenv"],
  });
  const row = app.currentRow;
  const pool = row?.kind === "project" ? (row.pool ?? []).filter((x) => x.project.kind !== "local") : [];
  if (pool.length) {
    const on = pool.every((x) => x.project.noChecksReady === true);
    opts.push({ id: "nochecks", label: `No checks counts as ready: ${on ? "on — a change with no checks may merge" : "off — a change with no checks never merges"}`, hint: row!.project!.title, keywords: ["checks", "merge", "no forge", "local", "ci"] });
  }
  opts.push({ id: "run", label: "Start a run — one task each, across machines", hint: contextProject ? "this project" : "select a project first" });
  opts.push({ id: "usage", label: "Usage — tokens and estimated cost, per period", hint: "every machine" });
  opts.push({
    id: "setup",
    label: "Set up this machine — Claude Code, gh, Tailscale: what is missing, and the ! command for each",
    hint: "a checklist",
    keywords: ["setup", "onboarding", "login", "log in", "sign in", "install", "checklist", "first run"],
  });
  opts.push(...foldOptions(app));
  opts.push({ id: "movechat", label: "Move the chat to another machine — the open one, else the covey chat", hint: "with its files", keywords: ["chat", "covey chat", "move chat", "relocate"] });
  opts.push({ id: "machine", label: "Machine control panel — update, restart, defaults, session memory", hint: "enter on a machine" });
  // Only offered when there is something to retry, so the list does not grow
  // a row that does nothing when every machine is up.
  if (offline.length) opts.push({ id: "retry", label: `Retry ${offline.length === 1 ? state.machines.get(offline[0]!)!.saved.name : `${offline.length} offline machines`}`, hint: "the client stopped dialling" });
  opts.push({ id: "updateclient", label: "Update covey — pull, rebuild, relaunch this client", hint: store.clientSource?.commit ?? "" });
  opts.push({ id: "addmachine", label: "Add machine (ws://host:port)", hint: store.fleets().length > 1 ? "into a fleet" : "" });
  opts.push({ id: "rmmachine", label: "Remove machine" });
  opts.push({ id: "newfleet", label: "New fleet — a second set of machines, kept apart", hint: store.fleets().filter((f) => f !== DEFAULT_FLEET).join(" · ") });
  opts.push({ id: "lod", label: `Detail: ${LOD_LABEL[state.lod].label}`, hint: "ctrl+o" });
  opts.push({ id: "settings", label: `Settings — theme, detail, the bell`, hint: themeFor(store.theme).label });
  opts.push({ id: "help", label: "Keyboard help", hint: "?" });
  return opts;
}

/**
 * The folds of the place the cursor is in. Enter and a click on a fleet or a
 * project open its chat, so the arrow keys and these rows are the way to fold.
 */
function foldOptions(app: AppCtx): PickOption[] {
  const { currentRow: row, store } = app;
  const opts: PickOption[] = [];
  if (row?.groupKey && row.kind !== "archived" && !(row.kind === "project" && row.archived)) {
    opts.push({ id: "foldproject", label: `${store.isExpanded(row.groupKey) ? "Fold" : "Unfold"} this project`, hint: "← and →", keywords: ["collapse", "expand"] });
  }
  if (store.fleets().length > 1) {
    const fleet = contextFleet(app);
    opts.push({ id: "foldfleet", label: `${store.isExpanded(fleetRowKey(fleet)) ? "Fold" : "Unfold"} the fleet ${fleet}`, hint: "← and →", keywords: ["collapse", "expand"] });
    opts.push({ id: "fleet", label: `Fleet control panel for ${fleet} — add a machine or a project, rename`, hint: "" });
  }
  return opts;
}

/** Builds the rows that act on the open thread. */
function threadOptions(t: NonNullable<PaletteThread>, modelRow: PickOption | null): PickOption[] {
  const opts: PickOption[] = [];
  opts.push({ id: "move", label: "Move thread to another machine", hint: "m" });
  opts.push({ id: "rename", label: "Rename thread", hint: "r" });
  if (modelRow) opts.push(modelRow);
  opts.push({ id: "mode", label: `Permission mode: ${t.permissionMode}` });
  opts.push({ id: "streaming", label: t.streaming ? "Streaming: on — text arrives token by token" : "Streaming: off — each reply lands whole", hint: "this thread" });
  opts.push({ id: "diff", label: "Show changes from the last turn", hint: "d" });
  opts.push({ id: "shell", label: "Open a shell in this thread's directory", hint: "ctrl+`" });
  if (t.latestTurn?.state === "running") opts.push({ id: "background", label: "Background the running tool calls", hint: "ctrl+b" });
  opts.push({ id: "revert", label: "Revert to before a turn… (files + conversation)" });
  if (t.queuedTurns > 0) opts.push({ id: "clearqueue", label: `Cancel ${t.queuedTurns} queued message${t.queuedTurns === 1 ? "" : "s"}` });
  opts.push({ id: "archive", label: t.archivedAt ? "Unarchive thread" : "Archive thread", hint: "x" });
  // Who merges the thread's pull request. Offered only while a watch runs:
  // there is nothing to merge before one, and nothing left after.
  if (t.watch?.state === "watching") opts.push({ id: "merge", label: t.watch.merge === "auto" ? `Merge policy: auto — covey merges #${t.watch.number} when it is green` : `Merge policy: manual — a person merges #${t.watch.number}`, hint: "M" });
  // The issue and the pull request open in the browser (#108): the web
  // client has the view in the page; the terminal has the link.
  if (t.issue) opts.push({ id: "openissue", label: `Open issue #${t.issue.number} on GitHub${t.issue.title ? ` — ${truncate(t.issue.title, 50)}` : ""}`, hint: "browser" });
  if (t.pullRequest && webUrl(t.pullRequest.url)) opts.push({ id: "openpr", label: `Open pull request #${t.pullRequest.number} on GitHub — into ${t.pullRequest.base}`, hint: "browser" });
  opts.push({ id: "stop", label: "Stop session process" });
  return opts;
}

/** Does what the palette row with this id names. */
function runPaletteCommand(app: AppCtx, id: string, t: PaletteThread, ms: PaletteSubject, offline: string[]) {
  const { openInput, openPick, projectCtx, state, store } = app;
  store.setOverlay(null);
  switch (id) {
    case "move": return moveThread(app);
    case "rename": return openInput("Rename thread", (v) => { store.setOverlay(null); void store.threadCommand({ type: "thread.rename", threadId: t!.id, title: v }); }, t!.title);
    case "model": return ms ? openModelFlow(app, ms) : undefined;
    case "mode": return openPick("Permission mode", PERMISSION_CYCLE.map((m) => ({ id: m, label: m, hint: m === "bypassPermissions" ? "runs tools without asking" : m === t!.permissionMode ? "current" : "" })), (m) => { store.setOverlay(null); void store.setPermissionMode(t!.id, m as PermissionMode); });
    case "streaming": return void store.setStreaming(t!.id, !t!.streaming);
    case "diff": return void store.toggleDiff();
    case "shell": return void store.toggleTerminal();
    case "background": return void store.background();
    case "revert": return openRewind(app);
    case "continue": return askToContinue(app);
    case "retrysend": { const m = store.failedSend(); if (m) store.retrySend(m.turnId); return; }
    case "editsend": { const m = store.failedSend(); if (m) editSend(app, m.turnId); return; }
    case "clearqueue": { for (const it of [...(state.view?.items.values() ?? [])]) if (it.kind === "user" && it.queued) void store.cancelQueued(it.turnId!); return; }
    case "quiet": return;
    case "archive": return void store.threadCommand({ type: "thread.archive", threadId: t!.id, archived: !t!.archivedAt });
    case "merge": return void store.threadCommand({ type: "thread.setMerge", threadId: t!.id, merge: t!.watch?.merge === "auto" ? "manual" : "auto" });
    case "openissue": {
      // The daemon records the URL when the forge could read the issue; else it is the issue address the forge gives (#282).
      const url = t!.issue!.url ?? issueUrl(state.machines.get(state.view!.machine)?.projects.get(t!.projectId)?.links, t!.issue!.number);
      return url?.startsWith("http") ? openLink(app, url) : store.notify("no URL for that issue: the forge of this project gives no issue address", "error");
    }
    case "openpr": return webUrl(t!.pullRequest!.url) ? openLink(app, t!.pullRequest!.url) : store.notify("this pull request has no web page: the project has no forge", "warning");
    case "stop": return void store.threadCommand({ type: "session.stop", threadId: t!.id });
    case "new": return void newThread(app);
    case "addproject": return addProject(app);
    case "pooladd": return addToPool(app);
    case "env": { const at = projectCtx(); return projectSecrets(app, at.machine, at.projectId); }
    case "nochecks": {
      const pool = (app.currentRow?.pool ?? []).filter((x) => x.project.kind !== "local");
      return pool.length ? void store.setNoChecksReady(pool, !pool.every((x) => x.project.noChecksReady === true)) : undefined;
    }
    case "run": return startRun(app);
    case "usage": return void store.loadUsage(0, "thread");
    case "movechat": return moveChatRow(app);
    case "foldproject": return app.currentRow?.groupKey ? store.toggleExpanded(app.currentRow.groupKey) : undefined;
    case "foldfleet": return store.toggleExpanded(fleetRowKey(contextFleet(app)));
    case "fleet": return fleetPanel(app, contextFleet(app));
    case "machine": return machinePanel(app);
    case "setup": { const m = setupMachine(app); return m ? void store.openSetup(m) : store.notify("no machine is connected, so there is nothing to set up", "warning"); }
    case "retry": { for (const k of offline) store.retryMachine(k); return; }
    case "updateclient": return updateClient(app);
    // The fleet first, because a machine joins one at the moment it is
    // added: the client tells it so at its first hello, and a machine
    // added into the wrong fleet has to be moved from its own panel.
    case "addmachine": return pickFleet(app, "Add a machine to which fleet?", (fleet) => askMachine(app, fleet), true);
    case "newfleet": return newFleet(app, (fleet) => askMachine(app, fleet));
    case "rmmachine": return openPick("Remove machine", state.order.map((k) => ({ id: k, label: state.machines.get(k)!.saved.name, hint: k })), (k) => { store.setOverlay(null); store.removeMachine(k); });
    case "lod": return lodPick(app);
    case "settings": return settingsPanel(app);
    case "help": return store.setOverlay({ kind: "help" });
  }
}

/**
 * What enter does on a sidebar row, and therefore what a click does too —
 * the point of routing both through here is that the mouse can never learn a
 * different vocabulary from the keyboard.
 */
export function activateRow(app: AppCtx, row?: SidebarRow) {
  const { openMachine, openThread, setOvCursor, store } = app;
  if (!row) return;
  switch (row.kind) {
    case "chat": return openChatRow(app);
    case "thread": {
      // The preview has usually opened it already; re-selecting would throw
      // away the snapshot and fetch it again. What it does not have is
      // scrollback — it fetched only what it could paint — so opening the
      // thread for real pulls a page of that in behind the transcript.
      if (row.machine !== openMachine || row.thread!.id !== openThread) void store.select({ machine: row.machine, threadId: row.thread!.id });
      else void store.loadOlder();
      store.setFocus("composer");
      return;
    }
    // Enter and a click open the project's chat; the arrow keys fold the row.
    // A project inside the ARCHIVED section is put away, so enter does
    // nothing there. The summary pane already names what is in it, and
    // the way back is `x`, or `n`, which brings the project out and works in
    // it.
    case "project": return openChatRow(app, row);
    case "machines": return store.toggleExpanded(machinesKey(row.fleet ?? DEFAULT_FLEET));
    case "run": {
      setOvCursor(0);
      return store.setOverlay({ kind: "run", machine: row.machine, runId: row.run!.id, marked: new Set(), busy: null });
    }
    case "member": {
      // A member with a thread opens it, wherever that thread lives; one
      // without opens the run, which is where dispatch is.
      const m = row.member!;
      const mk = m.threadId ? store.machineKeyOf(m.machineId) : null;
      if (mk && m.threadId) { void store.select({ machine: mk, threadId: m.threadId }); store.setFocus("composer"); return; }
      setOvCursor(row.run!.members.indexOf(m));
      return store.setOverlay({ kind: "run", machine: row.machine, runId: row.run!.id, marked: new Set(), busy: null });
    }
    case "archived": return store.toggleExpanded(archiveKey(row.groupKey!), false);
    case "archivedProjects": return store.toggleExpanded(projectsArchiveKey(row.fleet ?? DEFAULT_FLEET), false);
    case "machine": return machinePanel(app, row.machine);
    case "fleet": return openChatRow(app, row);
    case "empty": return addProject(app, row.fleet);
  }
}
