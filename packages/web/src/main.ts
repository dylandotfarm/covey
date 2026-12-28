/**
 * The page. It dials the daemon that served it, then every other machine that
 * daemon names, folds what they say into `State`, and paints on a frame
 * boundary — never per event, because a daemon in the middle of a turn
 * re-sends an item every few tens of milliseconds and the phone has one
 * thread for the paint and the keyboard.
 */
import { actionPrompt, chatOpenCall, chatOpenError, applyDrop, budgetValue, DECISION_HOSTS, DEFAULT_DECISION_SECRET, coveyCommand, largeDropPrompt, MachineClient, shellCommand, uploadingLabel, uuid, failedLine } from "@covey/client";
import { asLod, DEFAULT_LOD, WEB_CLIENT, type Lod, type ApprovalItem, type Command, type DecisionProvider, type PeerMachine, type PermissionMode, type QuestionItem } from "@covey/protocol";
import { Renderer, type Actions } from "./render.js";
import { DECISION_ROW, chatChoosing, chatStep, addMachine, applyShellEvent, applyShellSnapshot, applyThreadEvent, applyThreadSnapshot, baseHash, composerKey, emptyState, itemHash, machineHttpBase, mediaHash, openView, pendingAttachments, pendingBytes, primaryMachine, refuseSend, retrySend, editSend, sendWaiting, type SendGo, routeOf, isSettingsHash, neighbourThread, SETTINGS_HASH, readLayoutPrefs, sendDraft, takeDraft, draftEdited, setPendingAttachments, syncAttachments, threadHash, viewActions, viewRowNumber, type MachineSlot, type Route, type SheetTarget, type View } from "./state.js";
import { attachingLabel, readConfirmed, readPicked, sendingLabel } from "./attach.js";
import { picked, shrinkInBrowser, uploadInBrowser } from "./shrink.js";
import { RunPanel } from "./runPanel.js";
import { CopyDesk } from "./copies.js";

const TOKEN_KEY = "covey.token";
/** Where this device keeps its level of detail (#149). */
const LOD_KEY = "covey.lod";
/** Where this device keeps whether it paints covey's own hidden threads. */
const SHOW_HIDDEN_KEY = "covey.showHidden";
/** Where this device keeps its layout: where the sidebar starts, its width, and whether it is hidden. */
const LAYOUT_KEY = "covey.layout";

/**
 * The level this device reads transcripts at, from the last time it was set.
 *
 * A preference of the device rather than of the machine, so it lives here and
 * travels in no command: the phone reads a thread at `compact` while the
 * laptop that runs the same thread reads it at `full`. A value written by a
 * newer covey reads back as "no opinion", and the default stands.
 */
function readLod(): Lod {
  return asLod(localStorage.getItem(LOD_KEY)) ?? DEFAULT_LOD;
}

/** The token from `?token=` on the URL, kept for the next visit, or the kept one. */
function readToken(): string | undefined {
  const url = new URL(location.href);
  const given = url.searchParams.get("token");
  if (given) {
    localStorage.setItem(TOKEN_KEY, given);
    url.searchParams.delete("token");
    history.replaceState(null, "", url.toString());
    return given;
  }
  return localStorage.getItem(TOKEN_KEY) ?? undefined;
}

const state = emptyState();
state.lod = readLod();
state.showHidden = localStorage.getItem(SHOW_HIDDEN_KEY) === "1";
state.layout = readLayoutPrefs(localStorage.getItem(LAYOUT_KEY));
const clients = new Map<string, MachineClient>();
/** Read once: the page's token, if this address needs one. The media route takes it too (#110). */
const token = readToken();

/**
 * What is on screen is in the URL: a thread, `#/t/<machine>/<thread>`, or an
 * issue or a pull request, `#/gh/<machine>/<project>/<number>`. The browser's
 * back control, a swipe from the edge, and a reload all read the same thing,
 * and the list is the page with no hash. A route for a machine the page has
 * not dialled yet waits until that machine's snapshot arrives.
 */
let pendingRoute: Route = routeOf(location.hash);
/** The thread was entered from the list on this page, so back is a step back. */
let enteredFromList = false;
/** The item was opened from this page, so back is a step back to what it was opened over. */
let enteredItem = false;
/** This page opened the settings page, so its close is one step back to the screen under it. */
let enteredSettings = false;
let frame = 0;
const paint = () => { frame = 0; renderer.paint(state); runPanel.sync(state); };
/** One paint per frame, however many events arrived. */
const schedule = () => { if (!frame) frame = requestAnimationFrame(paint); };

/** Dial one machine and bind its events to its slot. */
function dial(slot: MachineSlot, token: string | undefined) {
  const client = new MachineClient({ name: slot.name, url: slot.key, token }, {
    state: (s, err) => {
      slot.conn = s; slot.connError = err ?? null; schedule();
      if (s === "connected" && slot.primary) askAccess(client);
      if (s === "connected") runPanel.reconnected(slot.key);
      // A message that waited for this machine goes now. It never reached
      // the daemon, so it cannot arrive twice.
      if (s === "connected") sendWaiting(state, slot.key, sendTurn, schedule);
      copies.follow(slot);
    },
    shellSnapshot: (snap) => {
      applyShellSnapshot(slot, snap);
      if (slot.primary) document.title = `covey · ${snap.machine.name}`;
      if (pendingRoute?.machine === slot.key) { const r = pendingRoute; pendingRoute = null; applyRoute(r); }
      schedule();
    },
    shellEvent: (ev) => { applyShellEvent(state, slot, ev); schedule(); },
    shellSynchronized: () => schedule(),
    threadEvent: (threadId, ev) => { if (applyThreadEvent(state, slot.key, threadId, ev)) schedule(); },
    threadSynchronized: () => schedule(),
    terminalEvent: (terminalId, ev) => runPanel.event(terminalId, ev),
    machinePanels: (panels) => { slot.panels = panels; schedule(); },
    machineUpdate: (update) => {
      slot.update = update;
      // The drop that follows is the update working: give the client the
      // long budget, so the reconnect that reports success can happen.
      if (update.state === "restarting") client.expectRestart();
      schedule();
    },
  }, { clientName: WEB_CLIENT });
  clients.set(slot.key, client);
  client.start();
}

/**
 * The primary daemon's token, its other addresses, and the fleet. Asked once
 * per connection: the list changes only when the TUI sends a new one, and
 * the next connection picks that up.
 */
function askAccess(client: MachineClient) {
  client.rpc("machine.access", {}).then((a) => {
    state.access = a;
    // No fallback to the old `a.fleet` name here, unlike the phone: this page
    // is served by the daemon it asks, so the two are always one build.
    for (const m of a.peers ?? []) dialMember(m);
    schedule();
  }).catch(() => {});
}

/** Dial a machine the primary named, unless it is the primary or already dialled. */
function dialMember(m: PeerMachine) {
  const primary = primaryMachine(state);
  if (m.machineId && primary?.info?.machineId === m.machineId) return;
  let key: string;
  try { key = new URL(m.url).toString().replace(/\/$/, ""); } catch { return; }
  const known = state.machines.get(key);
  const slot = known ?? addMachine(state, key, m.name, false, m.token);
  slot.machineId = m.machineId;
  if (known) copies.follow(known); else dial(slot, m.token);
}

/** Put a thread on screen. The URL already names it; this is what the URL means. */
function showThread(machine: string, threadId: string) {
  const client = clients.get(machine);
  if (!client) return;
  if (state.view?.machine === machine && state.view.threadId === threadId) return;
  if (state.view) void clients.get(state.view.machine)?.unwatchThread();
  loadView(openView(state, machine, threadId));
}

/** Read a view from its machine, or from the copy of a machine that is away. */
function loadView(v: View) {
  const client = clients.get(v.machine);
  schedule();
  if (!client || copies.load(v)) return;
  client.watchThread(v.threadId).then((snap) => {
    if (state.view !== v) return; // the reader moved on
    applyThreadSnapshot(v, snap);
    schedule();
  }).catch((e: Error) => { if (state.view === v && !v.fromCopy) { v.loading = false; v.error = e.message; schedule(); } });
}

/** Take the thread off the screen. The URL no longer names one. */
function leaveThread() {
  if (!state.view) return;
  void clients.get(state.view.machine)?.unwatchThread();
  state.view = null;
  schedule();
}

/**
 * Put an issue or a pull request on screen (#108), over whatever is there.
 * The thread under it keeps its subscription: the item is a look aside, and
 * the return must cost nothing.
 */
function showItem(machine: string, projectId: string, number: number) {
  const iv = state.item;
  if (iv && iv.machine === machine && iv.projectId === projectId && iv.number === number) return;
  state.item = { machine, projectId, number, item: null, loading: true, error: null, busy: false, draft: "" };
  schedule();
  loadItem();
}

/** Read the item on screen from its daemon. */
function loadItem() {
  const iv = state.item;
  const client = iv && clients.get(iv.machine);
  if (!iv || !client) return;
  iv.loading = true;
  schedule();
  client.rpc("github.item", { projectId: iv.projectId, number: iv.number }).then((item) => {
    if (state.item !== iv) return; // the reader moved on
    iv.item = item; iv.loading = false; iv.error = null;
    schedule();
  }).catch((e: Error) => { if (state.item === iv) { iv.loading = false; iv.error = e.message; schedule(); } });
}

/** What the hash means, applied. */
function applyRoute(r: Route) {
  // The sheet belongs to the screen it was opened from. The screen is changing.
  state.sheet = null;
  // A route that names a picture covey does not hold is one nobody opened from
  // this page: a reload, or a pasted URL. The picture cannot be named in the
  // hash (see `Route`), so there is nothing to restore — put the address bar
  // back to the screen it was over rather than leave it saying otherwise.
  if (r?.media && !state.media) { location.replace(baseHash(r)); return; }
  // Off a `/media` route, no picture. This is the one place a picture closes,
  // so the tap, `esc`, the in-page control and the browser's own all end here.
  if (!r?.media) state.media = null;
  if (!r) { enteredFromList = false; enteredItem = false; state.item = null; leaveThread(); schedule(); return; }
  if (!clients.has(r.machine)) { pendingRoute = r; return; }
  if (r.kind === "thread") { state.item = null; showThread(r.machine, r.threadId); schedule(); return; }
  showItem(r.machine, r.projectId, r.number);
}

/** The hash of the screen on show, with no picture over it. */
function screenHash(): string {
  if (state.item) return itemHash(state.item.machine, state.item.projectId, state.item.number);
  return state.view ? threadHash(state.view.machine, state.view.threadId) : "";
}

const actions: Actions = {
  toggleRow(key) {
    const next = new Set(state.toggledRows);
    next.has(key) ? next.delete(key) : next.add(key);
    state.toggledRows = next;
    // No `schedule()`: the browser has already opened or shut the `<details>`,
    // and a paint here would rebuild the row under the finger that did it.
  },
  showRun(terminalId) {
    runPanel.show(terminalId);
    schedule();
  },
  setShowHidden(on) {
    state.showHidden = on;
    localStorage.setItem(SHOW_HIDDEN_KEY, on ? "1" : "0");
    schedule();
  },
  setLod(lod) {
    state.lod = lod;
    // The taps go with it: each was an answer to the level it was made at, and
    // at the new one half of them would mean the opposite.
    state.toggledRows = new Set();
    localStorage.setItem(LOD_KEY, lod);
    schedule();
  },
  setLayout(change) {
    const before = state.layout.wideFrom;
    state.layout = { ...state.layout, ...change };
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(state.layout));
    if (state.layout.wideFrom !== before) watchWidth();
    schedule();
  },
  closeThread() {
    // The list stays on the screen in the wide layout, so the thread closes to
    // the page with no route rather than to the step before it (#342).
    if (location.hash) location.hash = ""; else applyRoute(null);
  },
  stepThread(step) {
    const ref = neighbourThread(state, step);
    if (ref) actions.openThread(ref.machine, ref.thread.id);
  },
  openThread(machine, threadId) {
    const hash = threadHash(machine, threadId);
    enteredFromList = true;
    if (location.hash === hash) applyRoute(routeOf(hash)); else location.hash = hash;
  },
  back() {
    // A picture is over everything, so it is the first thing back shuts — and
    // it shuts by going back, because it was opened by going forward (#167).
    if (state.media) { history.back(); return; }
    // An item opened from this page is one step back in the history. One
    // opened by its URL has nothing behind it, so the thread it belongs
    // over, or the list, is put there instead of a step back out of the page.
    if (state.item) {
      if (enteredItem) history.back();
      else location.replace(state.view ? threadHash(state.view.machine, state.view.threadId) : `${location.pathname}${location.search}`);
      return;
    }
    if (!state.view) return;
    // The wide layout has no list screen to go back to: the list is beside the thread.
    if (state.wide) { actions.closeThread(); return; }
    // The same rule for a thread entered from the list.
    if (enteredFromList) history.back(); else location.replace(`${location.pathname}${location.search}`);
  },
  openItem(machine, projectId, number) {
    const hash = itemHash(machine, projectId, number);
    enteredItem = true;
    if (location.hash === hash) showItem(machine, projectId, number); else location.hash = hash;
  },
  refreshItem() { loadItem(); },
  runAction(machine, threadId, action) {
    // A link never runs on its own: the reader's click is the act and this question comes before the command (#277).
    const m = state.machines.get(machine);
    const v = state.view;
    const t = m && v && v.machine === machine && v.threadId === threadId ? viewActions(state, v).get(action) : undefined;
    const client = clients.get(machine);
    if (!m || !t || !client) { fail(new Error(`The action “${action}” is not available on this machine.`)); return; }
    const prompt = actionPrompt(t, m.name);
    if (!confirm(`${prompt.title}\n\n${prompt.detail}`)) return;
    client.runAction(threadId, action).catch(fail);
  },
  actItem(action) {
    const iv = state.item;
    const client = iv && clients.get(iv.machine);
    if (!iv || !client || iv.busy) return;
    iv.busy = true; iv.error = null;
    schedule();
    client.rpc("github.act", { projectId: iv.projectId, number: iv.number, action }).then((item) => {
      if (state.item !== iv) return;
      iv.item = item; iv.busy = false; iv.draft = "";
      schedule();
    }).catch((e: Error) => { if (state.item === iv) { iv.busy = false; iv.error = e.message; schedule(); } });
  },
  setItemDraft(text) { if (state.item) state.item.draft = text; },
  send(text) {
    const v = state.view;
    if (!v) return;
    const { machine, threadId } = v;
    // A covey command is the page's own work and never reaches the agent (#16).
    const own = coveyCommand(text);
    if (own) {
      if (own.name !== "clear") { fail(new Error(`/${own.name} is not a command covey answers`)); return; }
      // The draft and its chips go only once the daemon has taken the command.
      // `thread.clear` is the one command here that is refused — `busy`, under
      // a running turn — and a reader who loses the files they picked to a
      // refusal has lost them for nothing.
      clients.get(machine)?.command({ type: "thread.clear", threadId }).then(() => {
        takeDraft(state, machine, threadId);
        schedule();
      }).catch(fail);
      return;
    }
    // A `!` command runs on the daemon's machine, in a pty (#253). What it
    // prints comes back in its `shell` item; a screen it draws, `RunPanel` shows.
    const command = shellCommand(text);
    if (command !== null) {
      if (!command) { fail(new Error("write a command after the !")); return; }
      const size = runPanel.sizeFor(renderer.timeline);
      // The command stays in the box until it has started, as a message does (#335).
      clients.get(machine)?.rpc("shell.run", { threadId, command, ...size }).then((r) => {
        takeDraft(state, machine, threadId);
        schedule();
        runPanel.started(r.terminalId, size);
      }).catch((e: Error) => fail(new Error(`!${command}: ${e.message}`)));
      return;
    }
    // The composer empties at once, and the message goes into the transcript
    // marked while it goes. A failure keeps it there, with its files.
    void sendDraft(state, machine, threadId, text, sendTurn, schedule).then(saySendFailed);
  },
  retrySend(turnId) {
    const v = state.view;
    if (v) void retrySend(state, v.machine, v.threadId, turnId, sendTurn, schedule).then(saySendFailed);
  },
  editSend(turnId) {
    const v = state.view;
    if (v && editSend(state, v.machine, v.threadId, turnId)) schedule();
  },
  attachTags() {
    const v = state.view;
    return v ? [...new Set(pendingAttachments(state, v.machine, v.threadId).map((a) => a.tag))] : [];
  },
  async attachFiles(files, draft) {
    const v = state.view;
    if (!v) return null;
    const { machine, threadId } = v;
    const held = pendingAttachments(state, machine, threadId);
    state.attaching = attachingLabel(files);
    schedule();
    let read;
    try {
      read = await readPicked(files.map(picked), shrinkInBrowser, pendingBytes(held));
    } finally {
      state.attaching = null;
      schedule();
    }
    // The reader may have left the thread while a photograph was scaling.
    if (state.view?.machine !== machine || state.view.threadId !== threadId) return null;
    // A file over what a message carries inline is neither sent nor refused
    // until the reader says: it goes to the machine's own `/upload`, which
    // costs them the link and leaves the bytes in the worktree. The words are
    // `largeDropPrompt`'s, so the terminal and the phone ask the same thing.
    const attachments = [...read.attachments];
    const failed = [...read.failed];
    const prompt = largeDropPrompt(read.large.map((f) => ({ name: f.name, size: f.size })));
    if (prompt && confirm(`${prompt.title}\n\n${prompt.detail}`)) {
      const base = machineHttpBase(state.machines.get(machine));
      const sent = await readConfirmed(read.large, uploadInBrowser(base, threadId, (name, at, of_) => {
        state.attaching = uploadingLabel(name, at, of_);
        schedule();
      }));
      state.attaching = null;
      schedule();
      // And again: an upload is minutes, which is long enough to walk away.
      if (state.view?.machine !== machine || state.view.threadId !== threadId) return null;
      attachments.push(...sent.attachments);
      failed.push(...sent.failed);
    }
    // A file that did not attach, and a file that attached but not the way the
    // reader meant, each say so where every other failure on this page says it.
    for (const w of read.warnings) fail(new Error(w));
    for (const f of failed) fail(new Error(f.message));
    if (attachments.length === 0 && failed.length === 0) return null;
    // The caret belongs to the renderer, so the tags are worked out here and
    // put into the draft there. The draft is only what they must be unique
    // against, and it is read now and not at the pick: the reader types
    // through an upload (#336).
    const now = state.drafts.get(composerKey(machine, threadId)) ?? draft;
    const drop = applyDrop(now, now.length, attachments, pendingAttachments(state, machine, threadId), failed);
    setPendingAttachments(state, machine, threadId, drop.attachments);
    schedule();
    const before = new Set(held.map((a) => a.tag));
    return [...new Set(drop.attachments.map((a) => a.tag))].filter((t) => !before.has(t));
  },
  interrupt() {
    const v = state.view;
    if (v) clients.get(v.machine)?.command({ type: "turn.interrupt", threadId: v.threadId }).catch(fail);
  },
  respondApproval(item: ApprovalItem, behavior, always) {
    viewClient()?.command({ type: "approval.respond", threadId: item.threadId, requestId: item.requestId, behavior, ...(always ? { updatedPermissions: item.suggestions } : {}) }).catch(fail);
  },
  respondQuestion(item: QuestionItem, answers) {
    viewClient()?.command({ type: "question.respond", threadId: item.threadId, requestId: item.requestId, answer: answers[0] ?? "", answers }).catch(fail);
  },
  newThread(machine, projectId) {
    state.choosing = null;
    const threadId = uuid();
    clients.get(machine)?.command({ type: "thread.create", projectId, threadId, sessionId: uuid() })
      .then(() => actions.openThread(machine, threadId))
      .catch(fail);
  },
  openChat(at, machine) {
    state.choosing = null;
    const step = chatStep(state, at, machine);
    if (step.kind === "thread") { actions.openThread(step.machine, step.threadId); return; }
    if (step.kind === "error") { fail(new Error(step.message)); return; }
    if (step.kind === "choose") { state.choosing = chatChoosing(at); schedule(); return; }
    const name = state.machines.get(step.machine)?.name ?? step.machine;
    const client = clients.get(step.machine);
    if (!client) { fail(new Error(chatOpenError("not connected", name, step.scope))); return; }
    const { method, params } = chatOpenCall(step.scope, step.machine);
    client.rpc(method, params)
      .then(({ threadId }) => actions.openThread(step.machine, threadId))
      .catch((e: Error) => fail(new Error(chatOpenError(e.message, name, step.scope))));
  },
  chooseMachine(rowKey) { state.choosing = state.choosing === rowKey ? null : rowKey; schedule(); },
  toggleFold(rowKey) {
    if (state.folded.has(rowKey)) state.folded.delete(rowKey); else state.folded.add(rowKey);
    schedule();
  },
  retry() { for (const c of clients.values()) if (c.state === "offline" || c.state === "error") c.retry(); schedule(); },
  setDraft(machine, threadId, text) {
    state.drafts.set(composerKey(machine, threadId), text);
    // Deleting the chip drops the file. Only a change in the count repaints:
    // a paint per keystroke is what the frame budget cannot afford.
    const before = pendingAttachments(state, machine, threadId).length;
    const went = draftEdited(state, machine, threadId, text);
    if (syncAttachments(state, machine, threadId, text).length !== before || went) schedule();
  },
  refuseSend(machine, threadId, reason) { refuseSend(state, machine, threadId, reason); schedule(); },
  /**
   * Open or close the settings page. It is a route (#342), so the back control
   * closes it as well. A close after an open on this page is one step back; a
   * page that opened on the route puts back what is open under it.
   */
  toggleAddresses() {
    state.sheet = null;
    if (!state.showAddresses) { enteredSettings = true; location.hash = SETTINGS_HASH; return; }
    if (enteredSettings) { history.back(); return; }
    location.hash = screenHash();
  },
  updateMachine(machine) {
    const slot = state.machines.get(machine);
    const client = clients.get(machine);
    if (!slot || !client) return;
    const busy = [...slot.threads.values()].filter((t) => t.status === "running" || t.status === "starting").length;
    if (!confirm(`Update ${slot.name}: pull, rebuild and restart the daemon?${busy ? ` ${busy} running turn${busy === 1 ? "" : "s"} will be interrupted.` : ""}`)) return;
    client.rpc("machine.update", { restart: true }).then((u) => { slot.update = u; schedule(); }).catch(fail);
  },
  restartMachine(machine) {
    const slot = state.machines.get(machine);
    const client = clients.get(machine);
    if (!slot || !client) return;
    if (!confirm(`Restart the daemon on ${slot.name}? Running turns will be interrupted.`)) return;
    client.expectRestart();
    client.rpc("machine.restart", {}).catch(fail);
  },
  setBind(machine, bind) {
    clients.get(machine)?.command({ type: "machine.settings", bind }).catch(fail);
  },
  archiveThread(machine, threadId) {
    clients.get(machine)?.command({ type: "thread.archive", threadId, archived: true }).catch(fail);
  },
  openMedia(src, alt) {
    const base = screenHash();
    // A picture always opens from a transcript or from an item's own body, so
    // there is always a screen under it. With none there would be nothing for
    // the back control to return to, and the hash would name a layer over the
    // list, which `routeOf` reads as the list itself.
    if (!base) return;
    state.media = { src, alt };
    const hash = mediaHash(base);
    // `location.hash` pushes an entry, which is the whole point: the reader
    // went forward, so back comes out again.
    if (location.hash === hash) schedule(); else location.hash = hash;
  },
  closeMedia() {
    if (!state.media) return;
    // Never by clearing the state: that would leave the entry behind, and the
    // next back would be a press that did nothing.
    history.back();
  },
  openSheet(target) { state.sheet = { target, page: "" }; schedule(); },
  closeSheet() { state.sheet = null; schedule(); },
  sheetPage(page) { if (state.sheet) { state.sheet.page = page; schedule(); } },
  sheetChoose(id) {
    const sh = state.sheet;
    if (!sh) return;
    const client = clients.get(sh.target.machine);
    if (!client) return;
    const cmd = sheetCommand(sh.target, sh.page, id);
    if (!cmd) return;
    // Turning the web server off on a machine takes the phone client with it.
    if (cmd.type === "machine.settings" && cmd.webEnabled === false
      && !confirm(`Stop the web server on ${state.machines.get(sh.target.machine)?.name ?? "that machine"}? Nothing serves the phone client from there afterwards.`)) return;
    state.sheet = null;
    schedule();
    client.command(cmd).catch(fail);
  },
  sheetAct(id) {
    const sh = state.sheet;
    // The decision model's text rows (#206) live on a machine's sheet.
    if (sh && sh.target.kind === "machine" && id.startsWith(DECISION_ROW)) return decisionAct(sh.target.machine, id.slice(DECISION_ROW.length));
    if (!sh || sh.target.kind !== "thread") return;
    const { machine, threadId } = sh.target;
    // A row that opens an issue or a pull request (#115). It needs no client:
    // the item screen reads the item itself.
    const number = viewRowNumber(id);
    if (number !== null) {
      const projectId = state.machines.get(machine)?.threads.get(threadId)?.projectId;
      if (!projectId) return;
      state.sheet = null;
      actions.openItem(machine, projectId, number);
      return;
    }
    const client = clients.get(machine);
    if (!client) return;
    if (id === "rename") {
      const now = state.machines.get(machine)?.threads.get(threadId)?.title ?? "";
      const title = prompt("Name this conversation", now)?.trim();
      if (!title || title === now) return;
      state.sheet = null;
      schedule();
      client.command({ type: "thread.rename", threadId, title }).catch(fail);
      return;
    }
    if (id === "archive") {
      if (!confirm("Archive this conversation? It leaves the list; the TUI brings it back.")) return;
      state.sheet = null;
      schedule();
      client.command({ type: "thread.archive", threadId, archived: true }).catch(fail);
      // Nothing is left on screen to archive, so the list comes back. A thread
      // archived from the list's sheet is not the one on screen, which stays.
      if (state.view?.machine === machine && state.view.threadId === threadId) actions.back();
    }
  },
};

/**
 * The command one choice on a sheet stands for, or null when the page names no
 * setting. A model of `""` clears the setting, and the thread or the machine
 * falls back to what the user's own Claude configuration says.
 */
function sheetCommand(target: SheetTarget, page: string, id: string): Command | null {
  if (target.kind === "thread") {
    const threadId = target.threadId;
    switch (page) {
      case "model": return { type: "thread.setModel", threadId, model: id || null };
      case "mode": return { type: "thread.setPermissionMode", threadId, mode: id as PermissionMode };
      case "streaming": return { type: "thread.setStreaming", threadId, streaming: id === "on" };
      default: return null;
    }
  }
  switch (page) {
    case "model": return { type: "machine.settings", defaultModel: id || null };
    case "mode": return { type: "machine.settings", defaultPermissionMode: (id || null) as PermissionMode | null };
    case "streaming": return { type: "machine.settings", defaultStreaming: id === "on" };
    case "web": return { type: "machine.settings", webEnabled: id === "on" };
    case "copies": return { type: "machine.settings", keepCopies: id === "on" };
    case "archive": return { type: "machine.settings", archiveOnMerge: id === "on" };
    case "live": return { type: "machine.settings", maxLiveSessions: budgetValue(id) };
    case "idle": return { type: "machine.settings", sessionIdleMinutes: budgetValue(id) };
    case `${DECISION_ROW}provider`: return { type: "machine.settings", decisions: { provider: id as DecisionProvider } };
    case `${DECISION_ROW}threshold`: return { type: "machine.settings", decisions: { threshold: Number(id) } };
    default: return null;
  }
}

/** Ask for one of the decision model's text fields and send it to the machine it belongs to. */
function decisionAct(machine: string, field: string) {
  const client = clients.get(machine);
  const info = state.machines.get(machine)?.info;
  if (!client || !info) return;
  const d = info.settings?.decisions;
  const name = d?.secret || DEFAULT_DECISION_SECRET;
  let cmd: Command | null = null;
  if (field === "baseUrl" || field === "model") {
    const host = DECISION_HOSTS.find((h) => h.id === d?.provider);
    const v = prompt(field === "baseUrl" ? "Base URL of the API, without the path" : "The model's name", d?.[field] || host?.[field] || "")?.trim();
    if (v === undefined || v === "") return;
    cmd = { type: "machine.settings", decisions: { [field]: v } };
  } else if (field === "secret") {
    const v = prompt("Name of the machine secret that holds the key", name)?.trim();
    if (!v) return;
    cmd = { type: "machine.settings", decisions: { secret: v } };
  } else if (field === "key") {
    // A browser prompt does not hide what is typed. The terminal's panel does.
    const v = prompt(`Key for ${name} on ${info.name}. The page does not hide it as you type; the terminal does.`)?.trim();
    if (!v) return;
    cmd = { type: "machine.setSecrets", secrets: [{ key: name, value: v }] };
  }
  if (!cmd) return;
  state.sheet = null;
  schedule();
  client.command(cmd).catch(fail);
}

const viewClient = () => (state.view ? clients.get(state.view.machine) : undefined);

/**
 * Send one local message as a `turn.send`. A photograph on a mobile link
 * takes seconds, and the socket says nothing meanwhile, so the mark under the
 * message says how much goes.
 */
const sendTurn: SendGo = (m, attachments) => {
  const client = clients.get(m.machine);
  if (!client) return Promise.reject(new Error("not connected"));
  const bytes = pendingBytes(attachments);
  if (bytes > 0) { state.outbox.update(m.machine, m.threadId, m.turnId, { progress: sendingLabel(bytes) }); schedule(); }
  return client.command({ type: "turn.send", threadId: m.threadId, turnId: m.turnId, text: m.text, ...(attachments.length ? { attachments } : {}) });
};

/** A send that failed says why once, where every other failure says it. The mark stays on the message. */
const saySendFailed = (why: string | null) => {
  if (why === "not connected") void copies.offer();
  else if (why !== null) fail(new Error(failedLine(why)));
};

function fail(e: Error) {
  const p = primaryMachine(state);
  if (!p) return;
  p.connError = e.message;
  schedule();
  setTimeout(() => { if (p.connError === e.message) { p.connError = null; schedule(); } }, 4000);
}

/** The conversations of a machine that is away, read from another one's copy. */
const copies = new CopyDesk(state, clients, {
  schedule, fail, reload: loadView, send: sendTurn,
  ask: (question) => Promise.resolve(confirm(question)),
  open: (machine, threadId) => actions.openThread(machine, threadId),
});

const renderer = new Renderer(document.getElementById("app")!, actions, token);
const runPanel = new RunPanel(renderer.runSlot, renderer.threadScreen, (machine) => clients.get(machine), fail);

// The browser's back control, a swipe from the edge, and the forward control
// all change the hash; the hash says what is on screen.
addEventListener("hashchange", () => onHash(location.hash));

/**
 * What a new hash means. The settings page is a route of its own that covers
 * whatever is open: the thread under it keeps its place, so the close puts it
 * back as it was. Every other hash is a screen, and closes the settings.
 */
function onHash(hash: string) {
  if (isSettingsHash(hash)) { state.showAddresses = true; state.sheet = null; schedule(); return; }
  if (state.showAddresses) { state.showAddresses = false; enteredSettings = false; }
  applyRoute(routeOf(hash));
}

// The two layouts (#342). The flag follows the window, so a window made
// narrow goes to the phone layout at once, with the same screen open. The
// width where the sidebar starts is the reader's (`LayoutPrefs.wideFrom`), so
// a change of it makes a new query.
let wideQuery: MediaQueryList | null = null;
const onWidth = () => { state.wide = !!wideQuery?.matches; schedule(); };
function watchWidth() {
  wideQuery?.removeEventListener("change", onWidth);
  const from = state.layout.wideFrom;
  wideQuery = from === null ? null : matchMedia(`(min-width: ${from}px)`);
  wideQuery?.addEventListener("change", onWidth);
  state.wide = !!wideQuery?.matches;
}
watchWidth();
// The note on the settings page names the window width, so a resize paints
// the settings page again. The automatic sidebar width is CSS alone.
addEventListener("resize", () => { if (state.showAddresses) schedule(); });
if (isSettingsHash(location.hash)) state.showAddresses = true;
// A phone that slept dropped its sockets. Each client has a budget of dials
// and may have spent it; the reader coming back is the reason to spend more.
addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") actions.retry(); });

const origin = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
dial(addMachine(state, origin, location.hostname, true, token), token);
schedule();
