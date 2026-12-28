import { LOD_ORDER, LOD_LABEL, type Lod, KNOWN_MODELS, modelLabel, type PermissionMode, type MachineInfo, type ClaudeInstall } from "@covey/protocol";
import { THEMES, themeFor } from "../theme.js";
import { buildSkew, buildLine } from "../build.js";
import { type PickOption, permissionModeLabel, machineFleet, isLoopbackUrl, type AppState, type MachineState } from "../store.js";
import { extensionNotes, liveValueLabel, sessionMemoryLabel, idleValueLabel, claudeValueLabel, claudeNotice, liveChoices, budgetValue, idleChoices, claudeChoices, claudeValue, CLAUDE_UPDATE, type BudgetChoice, type HiddenPanel, hiddenPanel } from "@covey/client";
import type { AppCtx } from "./model.js";
import { runningTurns } from "./projects.js";
import { openModelFlow } from "./models.js";
import { pickFleet } from "./fleets.js";
import { decisionsPage } from "./decisions.js";

/** The machine-wide default mode, in plain words. "" clears it. */
/**
 * Where a daemon listens. Three of the four choices are words; the fourth,
 * one address, is typed at `covey daemon --bind <ip>` and shown as it is.
 */
const BIND_MODES: PickOption[] = [
  { id: "tailnet", label: "Tailnet only", hint: "the tailnet address, plus this machine" },
  { id: "all", label: "Tailnet and LAN", hint: "every address the machine has; the LAN needs the token" },
  { id: "loopback", label: "This machine only", hint: "nothing reaches it from outside" },
];

function bindLabel(bind: string): string {
  return BIND_MODES.find((o) => o.id === bind)?.label ?? bind;
}

const MACHINE_MODES: PickOption[] = [
  { id: "", label: "From Claude settings", hint: "permissions.defaultMode" },
  { id: "default", label: "Manual", hint: "approve every tool" },
  { id: "acceptEdits", label: "Auto", hint: "file edits go through, other tools ask" },
  { id: "bypassPermissions", label: "Bypass", hint: "never ask" },
];

/**
 * The session-limit choices as panel rows. `@covey/client` holds the list, so
 * the phone offers the same words; this puts the TUI's own mark on the row in
 * force, the way every other picker here does.
 */
function budgetRows(choices: BudgetChoice[]): PickOption[] {
  return choices.map((c) => ({ id: c.id, label: c.label, hint: c.current ? "current" : c.hint }));
}

/**
 * What the hidden-threads switch says, in the words every client uses.
 *
 * `hiddenPanel` is `@covey/client`'s and not this file's: the page and the app
 * offer the same switch, and all three wrote their own sentence for it until
 * they had drifted. Pass it the threads of every machine; it counts what is
 * really hidden right now, because a switch labelled "hidden" over nothing
 * reads as a bug.
 */
function hiddenSwitch(state: AppState): HiddenPanel {
  return hiddenPanel([...state.machines.values()].flatMap((m) => [...m.threads.values()]), state.showHidden);
}

/** How much of a transcript is open before the reader taps. Also ctrl+o. */
export function lodPick(app: AppCtx) {
  const { openPick, store } = app;
  return openPick("Detail", LOD_ORDER.map((l) => ({ id: l, label: LOD_LABEL[l].label, hint: LOD_LABEL[l].hint })), (id) => {
  store.setOverlay(null);
  store.setLod(id as Lod);
});
}

/**
 * The palette.
 *
 * The five blocks in front of each name are that theme's accent and its four
 * state colours, because a reader who has not seen Everforest learns nothing
 * from the word. The picker applies the theme on enter rather than under the
 * cursor: the row the cursor sits on is read from a ref one render behind, and
 * repainting the whole screen per arrow key is the one thing `frames.ts`
 * exists to avoid.
 */
export function themePick(app: AppCtx) {
  const { openPick, store } = app;
  return openPick("Theme", THEMES.map((t) => ({
  id: t.id,
  label: t.label,
  hint: t.id === store.theme ? "current" : t.hint,
  swatch: [t.palette.accent, t.palette.success, t.palette.warning, t.palette.danger, t.palette.claude],
})), (id) => { store.setOverlay(null); store.setTheme(id); });
}

/**
 * This client's own settings: the palette, the level of detail, the bell.
 *
 * Every row here is the *device's* and no daemon hears about it — it is
 * written to this machine's `config.json` and read at the next start. That is
 * why it is a panel of its own rather than more rows on the machine control
 * panel, where everything else is a default a daemon keeps. Both the control
 * panel and ctrl+k open it, because "settings" is what a reader goes looking
 * for in either place.
 */
export function settingsPanel(app: AppCtx) {
  const { openPick, state, store } = app;
  const theme = themeFor(store.theme);
  openPick("covey settings — this client", [
    { id: "theme", label: `Theme: ${theme.label}`, hint: theme.hint, swatch: [theme.palette.accent, theme.palette.success, theme.palette.warning, theme.palette.danger, theme.palette.claude] },
    { id: "lod", label: `Detail: ${LOD_LABEL[state.lod].label}`, hint: "ctrl+o" },
    { id: "bell", label: `Bell: ${store.bell ? "on" : "off"}`, hint: store.bell ? "rings when a thread needs approval, finishes or fails" : "silent" },
    // The hidden threads are covey's automated reviewers. The hint counts
    // them, because a switch that says "off" over nothing reads as broken.
    { id: "hidden", ...hiddenSwitch(state) },
  ], (id) => {
    switch (id) {
      case "theme": return themePick(app);
      case "lod": return lodPick(app);
      case "bell": { store.setOverlay(null); store.setBell(!store.bell); return; }
      case "hidden": { store.setOverlay(null); store.toggleHidden(); return; }
    }
  });
}

/** The settings a machine reports, with the three defaults a daemon too old to send them leaves unset. */
function machineSettings(info: MachineInfo) {
  return info.settings ?? { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null };
}

/** What every part of the machine control panel reads about one machine. */
export interface MachinePanelCtx {
  machineKey: string;
  m: MachineState;
  info: MachineInfo;
  settings: ReturnType<typeof machineSettings>;
  budget: MachineInfo["sessionBudget"];
}

/**
 * Machine control panel — what used to need an ssh session: update the daemon
 * from git and restart it, and set the defaults every new thread on that
 * machine inherits. Opened with enter on a machine row.
 */
export function machinePanel(app: AppCtx, machineKey = app.contextMachine) {
  const { openPick, state, store } = app;
  const m = machineKey ? state.machines.get(machineKey) : undefined;
  if (!m) return;
  // The panel needs what only a connected daemon sends. On a machine the
  // client has given up on there is exactly one thing worth doing, so enter
  // does it rather than reporting the state back at the reader (issue #68).
  if (m.conn !== "connected" || !m.info) { store.retryMachine(machineKey!); return; }
  const info = m.info;
  const settings = machineSettings(info);
  // What `null` resolves to for the two session limits. Only the daemon can
  // say: the live ceiling is read from that machine's memory. Undefined on a
  // daemon built before the field, and the labels then say "default" alone.
  const budget = info.sessionBudget;
  const ctx: MachinePanelCtx = { machineKey: machineKey!, m, info, settings, budget };
  const opts = machinePanelOptions(app, ctx);
  openPick(`${info.name} — ${info.os}/${info.arch} · build ${buildLine(info.build)}${info.claudeCodeVersion ? ` · claude ${info.claudeCodeVersion}` : ""}`, opts, (id) => onMachinePanelPick(app, ctx, id));
}

/** The rows of the machine control panel, each labelled with the value in force. */
function machinePanelOptions(app: AppCtx, ctx: MachinePanelCtx): PickOption[] {
  const { state } = app;
  const { machineKey, m, info, settings, budget } = ctx;
  const busy = runningTurns(app, machineKey);
  // What this machine's Claude Code offers, not what covey was built
  // knowing: a machine on a newer Claude Code offers newer models. The
  // built-in list stands in for a daemon too old to send one.
  const models = info.models ?? KNOWN_MODELS;
  const defaultLabel = settings.defaultModel
    ? modelLabel(settings.defaultModel, models)
    : "from Claude settings";
  // "behind" is the reason most updates get run, so say it where the finger
  // already is instead of only in the summary behind it.
  const skew = buildSkew(state.clientBuild, info.build);
  const opts: PickOption[] = [
    { id: "update", label: "Update — pull, rebuild, restart", hint: skew === "behind" ? "older build than your client" : busy ? "interrupts running turns" : "" },
    { id: "restart", label: "Restart the daemon", hint: busy ? `${busy} running` : "" },
    { id: "model", label: `Default model: ${defaultLabel}`, hint: "set for a fleet or for all of covey" },
    { id: "mode", label: `Default mode: ${permissionModeLabel(settings.defaultPermissionMode)}`, hint: "new threads here" },
    { id: "streaming", label: `Default streaming: ${settings.defaultStreaming ? "on" : "off"}`, hint: "new threads here" },
    { id: "web", label: `Web server: ${settings.webEnabled ? "on" : "off"}`, hint: settings.webEnabled ? (info.webAddresses?.find((a) => a.reachable)?.url ?? "serving the phone client") : "serve the phone client from this machine" },
    // On unless the machine says otherwise, so an absent setting reads as on.
    { id: "archive", label: `Archive when merged: ${settings.archiveOnMerge === false ? "off" : "on"}`, hint: settings.archiveOnMerge === false ? "the merge arrives as a turn" : "no turn when a watch merges" },
    { id: "copies", label: `Keep copies of the fleet: ${settings.keepCopies === false ? "off" : "on"}`, hint: "to read and continue when a machine is away" },
    // A fleet is the machine's own answer, so this is where it is set: every
    // client reads it off the machine and groups it the same way.
    { id: "fleet", label: `Fleet: ${machineFleet(state, machineKey)}`, hint: "which machines this one works beside" },
    ...(settings.bind ? [{ id: "bind", label: `Reachable on: ${bindLabel(settings.bind)}`, hint: "where the daemon listens; changes at once" }] : []),
    // The memory dial of this machine. A session is a subprocess of about
    // 250 MB, so the ceiling is what the reader is really setting; the hint
    // prices it rather than repeating the number in the label.
    //
    // Both hints are short on purpose. `Overlay` gives the label what the
    // hint leaves of the row, so a long hint here truncates the label away
    // and the row reads as its own footnote. The picker each row opens is
    // where the reasoning fits.
    { id: "live", label: `Live sessions: ${liveValueLabel(settings.maxLiveSessions, budget)}`, hint: sessionMemoryLabel(settings.maxLiveSessions ?? budget?.liveLimit ?? 0, budget) || "the memory ceiling" },
    { id: "idle", label: `Release when idle: ${idleValueLabel(settings.sessionIdleMinutes, budget)}`, hint: "resumes from disk" },
    // Which `claude` the sessions run. The hint is the one thing to act on
    // when there is one — no `claude` here, a pick that is gone, a version
    // covey was not tested with — because the reader cannot fix what the row
    // does not name (#132).
    { id: "claude", label: `Claude Code: ${claudeValueLabel(info.claudeInstall)}`, hint: claudeNotice(info.claudeInstall) ?? "claude update" },
  ];
  // The small model that makes mechanical watch decisions (#206). Off unless
  // a reader sets it, so the label says so before it says anything else.
  opts.push({ id: "decisions", label: `Decision model: ${settings.decisions?.model ? "set" : "not set"}`, hint: settings.decisions?.model || "a small model for mechanical jobs" });
  opts.push(...extensionRow(state, machineKey));
  if (m.update) opts.push({ id: "log", label: "Show the last update's log", hint: m.update.state });
  // The same for a `claude update`. Without it the only account of a failed
  // update is the notice, which `barNotice` elides from the middle.
  if (m.claudeInstall) opts.push({ id: "claudeLog", label: "Show the last claude update's log", hint: m.claudeInstall.state });
  // The client's own settings, from the place a reader looks for settings.
  // They belong to this terminal, not to that daemon, and the hint says so.
  opts.push({ id: "settings", label: "covey settings — theme, detail, the bell", hint: "this client, not this machine" });
  return opts;
}

/** Does what the row picked on the machine control panel asks for. */
function onMachinePanelPick(app: AppCtx, ctx: MachinePanelCtx, id: string) {
  const { state, store } = app;
  const { machineKey, info, settings } = ctx;
  switch (id) {
    case "update": return void confirmUpdate(app, machineKey);
    case "restart": return confirmRestart(app, machineKey);
    case "model": return openModelFlow(app, { hover: "machine", target: { machine: machineKey, fleet: machineFleet(state, machineKey) } });
    case "mode": return pickMachineMode(app, ctx);
    case "streaming": {
      store.setOverlay(null);
      const on = !settings.defaultStreaming;
      void store.setMachineDefaults(machineKey, { defaultStreaming: on });
      store.notify(`${info.name}: new threads ${on ? "show text as it arrives" : "show each reply whole"}`);
      return;
    }
    case "web": {
      store.setOverlay(null);
      void store.setWebServer(machineKey, !settings.webEnabled);
      return;
    }
    case "copies": {
      store.setOverlay(null);
      const on = settings.keepCopies === false;
      void store.setMachineDefaults(machineKey, { keepCopies: on });
      store.notify(`${info.name} ${on ? "copies the conversations of its fleet" : "copies no conversation"}`);
      return;
    }
    case "archive": {
      store.setOverlay(null);
      const on = settings.archiveOnMerge === false;
      void store.setMachineDefaults(machineKey, { archiveOnMerge: on });
      // Short on purpose: the notice has one row, and what will not fit
      // goes from the middle of the sentence.
      store.notify(`${info.name}: ${on
        ? "a merged pull request archives its thread"
        : "the merge arrives as a turn"}`);
      return;
    }
    case "fleet": return pickFleet(app, `Which fleet is ${info.name} in?`, (f) => void store.setMachineFleet(machineKey, f), true, machineFleet(state, machineKey));
    case "bind": return pickMachineBind(app, ctx);
    // Both limits take the same shape: `""` clears the setting back to the
    // daemon's default, and any other id is the number to send. The daemon
    // re-sweeps on the spot, so a lower ceiling frees memory now.
    case "live": return pickLiveSessions(app, ctx);
    case "idle": return pickIdleRelease(app, ctx);
    case "claude": return void pickClaude(app, machineKey, info);
    case "decisions": return decisionsPage(app, ctx);
    case "log": { store.setOverlay({ kind: "update", machine: machineKey }); return; }
    case "claudeLog": { store.setOverlay({ kind: "update", machine: machineKey, claude: true }); return; }
    case "settings": return settingsPanel(app);
    case "extensions": return void store.notify(extensionNotesOf(state, machineKey).join("; "), "warning");
  }
}

/** What this machine's extensions say about it next to the rest of its fleet: "rules at rev 3, the fleet is at rev 5". */
function extensionNotesOf(state: AppState, machineKey: string): string[] {
  const fleet = machineFleet(state, machineKey);
  const same = [...state.machines.entries()].filter(([k, m]) => m.info && machineFleet(state, k) === fleet);
  return extensionNotes(machineKey, same.map(([k, m]) => ({ machine: k, id: m.info!.machineId, name: m.info!.name, away: m.conn !== "connected", extensions: m.info!.extensions ?? [] })));
}

/** A row only when there is something to say, because every row costs a row of the reader's screen. */
function extensionRow(state: AppState, machineKey: string): PickOption[] {
  const notes = extensionNotesOf(state, machineKey);
  return notes.length ? [{ id: "extensions", label: `Extensions: ${notes[0]}`, hint: notes.length > 1 ? `and ${notes.length - 1} more` : "covey admin extension sync" }] : [];
}

/** The picker for the permission mode new threads on one machine start in. */
function pickMachineMode(app: AppCtx, ctx: MachinePanelCtx) {
  const { openPick, store } = app;
  const { machineKey, info, settings } = ctx;
  return openPick(`Default mode on ${info.name}`, MACHINE_MODES.map((o) => ({
    ...o, hint: (o.id === "" ? settings.defaultPermissionMode === null : o.id === settings.defaultPermissionMode) ? "current" : o.hint,
  })), (mid) => {
    store.setOverlay(null);
    const mode = (mid || null) as PermissionMode | null;
    void store.setMachineDefaults(machineKey, { defaultPermissionMode: mode });
    store.notify(`${info.name}: new threads start in ${permissionModeLabel(mode)}`, mode === "bypassPermissions" ? "error" : "info");
  });
}

/** The picker for where one machine's daemon listens. */
function pickMachineBind(app: AppCtx, ctx: MachinePanelCtx) {
  const { openPick, store } = app;
  const { machineKey, info, settings } = ctx;
  return openPick(`Where ${info.name} listens`, BIND_MODES.map((o) => ({ ...o, hint: o.id === settings.bind ? "current" : o.hint })), (bid) => {
    store.setOverlay(null);
    if (bid === settings.bind) return;
    void store.setMachineDefaults(machineKey, { bind: bid }).then(
      () => store.notify(`${info.name} now listens on ${bindLabel(bid)}`, "success"),
      (e: Error) => store.notify(`${info.name}: ${e.message}`, "error"),
    );
  });
}

/** The picker for how many sessions one machine keeps live. */
function pickLiveSessions(app: AppCtx, ctx: MachinePanelCtx) {
  const { openPick, store } = app;
  const { machineKey, info, settings, budget } = ctx;
  return openPick(`Live sessions on ${info.name}`, budgetRows(liveChoices(settings.maxLiveSessions, budget)), (v) => {
    store.setOverlay(null);
    const n = budgetValue(v);
    void store.setMachineDefaults(machineKey, { maxLiveSessions: n });
    store.notify(`${info.name}: keeps ${n === null ? `as many sessions live as its memory allows${budget ? ` (${budget.liveLimit})` : ""}` : `${n} session${n === 1 ? "" : "s"} live`}`);
  });
}

/** The picker for how long one machine keeps an idle session. */
function pickIdleRelease(app: AppCtx, ctx: MachinePanelCtx) {
  const { openPick, store } = app;
  const { machineKey, info, settings, budget } = ctx;
  return openPick(`Release an idle session on ${info.name}`, budgetRows(idleChoices(settings.sessionIdleMinutes, budget)), (v) => {
    store.setOverlay(null);
    const n = budgetValue(v);
    void store.setMachineDefaults(machineKey, { sessionIdleMinutes: n });
    store.notify(`${info.name}: ${n === 0
      ? "keeps an idle session until the live-session limit releases it"
      : `releases an idle session after ${idleValueLabel(n, budget)}`}`);
  });
}

/**
 * The `claude` picker for one machine: which `claude` it runs, and a row that
 * runs `claude update`.
 *
 * Every `claude` on the machine is a `--version` the daemon has to run, so
 * the list is read when the row is pressed. The picker opens on what the
 * machine already said and fills in when the answer lands. Nothing here
 * restarts the daemon: covey finds the `claude` again for every session.
 */
export async function pickClaude(app: AppCtx, machineKey: string, info: MachineInfo) {
  const { openPick, store } = app;
  // The list and the handler are built together, because the handler reads
  // the rows: a repaint that replaced the options and kept the old handler
  // would do nothing for a path the first list did not hold.
  const build = (install: ClaudeInstall | undefined, loading: boolean) => {
    const rows = claudeChoices(install);
    const notice = claudeNotice(install);
    return {
      title: `Claude Code on ${info.name}${loading ? " — looking for claude…" : notice ? ` — ${notice}` : ""}`,
      options: rows.map((c) => ({ id: c.id, label: c.label, hint: c.current ? "current" : c.hint })),
      onPick: (id: string) => {
        const row = rows.find((c) => c.id === id);
        // Nothing to do, and nothing to say: the hint already says why.
        if (!row || !row.pickable || row.current) { store.setOverlay(null); return; }
        if (id === CLAUDE_UPDATE) { store.setOverlay(null); void store.updateClaude(machineKey); return; }
        store.setOverlay(null);
        void store.setClaudePath(machineKey, claudeValue(id)).then((got) => {
          if (got) store.notify(`${info.name}: runs ${claudeValueLabel(got)} from the next session on`, got.reason || got.warning ? "warning" : "success");
        });
      },
    };
  };
  const first = build(info.claudeInstall, true);
  openPick(first.title, first.options, first.onPick);
  const mine = store.state.overlay;
  const full = await store.claudeVersions(machineKey);
  // The overlay's own identity, and not `kind === "pick"`: a reader who
  // pressed a row while the list was read must not be handed the list again.
  if (!full || store.state.overlay !== mine) return;
  const next = build(full, false);
  // `setOverlay` and not `openPick`, which resets the cursor and the filter.
  store.setOverlay({ kind: "pick", ...next });
}

/** The connected daemon that runs on this machine, if the TUI has one. */
export function localMachineKey(app: AppCtx) {
  const { state } = app;
  return state.order.find((k) => isLoopbackUrl(k) && state.machines.get(k)?.conn === "connected");
}

/**
 * Update covey itself. The client cannot rebuild the code it is running from
 * inside its own event loop, so it quits with a request the CLI carries out:
 * pull, rebuild, then start us again. The daemon on that same checkout is
 * just as stale, so restarting it is offered in the same breath — at the cost
 * of the turns it is running.
 */
export function updateClient(app: AppCtx) {
  const { openPick, store } = app;
  const src = store.clientSource;
  if (!store.canRelaunch) { store.notify("start covey through the `covey` command to update it from inside", "error"); return; }
  if (!src?.canUpdate) { store.notify(`this client cannot update itself: ${src?.reason ?? "no git checkout"}`, "error"); return; }
  const localKey = localMachineKey(app);
  const busy = localKey ? runningTurns(app, localKey) : 0;
  const both: PickOption = { id: "both", label: "Update, restart the daemon and relaunch", hint: busy ? `ends ${busy} running turn${busy === 1 ? "" : "s"}` : "new code everywhere" };
  const clientOnly: PickOption = { id: "client", label: "Update and relaunch this client", hint: "daemon keeps the old build" };
  openPick(`Update covey? (${src.branch ?? "detached"} @ ${src.commit ?? "?"})`, [
    { id: "no", label: "Cancel", hint: src.root ?? "" },
    // When turns are running, the option that does not kill them comes first.
    ...(!localKey ? [{ id: "client", label: "Update and relaunch", hint: src.dirty ? "local changes may block the pull" : "" }]
      : busy ? [clientOnly, both] : [both, clientOnly]),
  ], (id) => {
    store.setOverlay(null);
    if (id === "no") return;
    store.requestRelaunch({ update: true, restartDaemon: id === "both" });
  });
}

/** Ask before an update: it pulls into the daemon's own checkout and restarts it. */
export async function confirmUpdate(app: AppCtx, machineKey: string) {
  const { openPick, state, store } = app;
  const name = state.machines.get(machineKey)?.info?.name ?? "machine";
  const src = await store.machineSource(machineKey);
  if (!src) return;
  if (!src.canUpdate) { store.setOverlay(null); store.notify(`${name} cannot update itself: ${src.reason ?? "no git checkout"}`, "error"); return; }
  // Same machine, same checkout: updating it updates the code this client is
  // running too, so do the whole thing at once instead of building twice.
  const mine = store.clientSource;
  if (store.canRelaunch && mine?.root && mine.root === src.root && isLoopbackUrl(machineKey)) { store.setOverlay(null); updateClient(app); return; }
  const busy = runningTurns(app, machineKey);
  const warn = [src.dirty ? "local changes may block the pull" : "", busy ? `${busy} running turn${busy === 1 ? "" : "s"} will be interrupted` : ""].filter(Boolean).join(" · ");
  openPick(`Update ${name}? (${src.branch ?? "detached"} @ ${src.commit ?? "?"})`, [
    { id: "no", label: "Cancel", hint: src.root ?? "" },
    { id: "yes", label: "Pull, rebuild and restart", hint: warn },
  ], (id) => {
    if (id !== "yes") { store.setOverlay(null); return; }
    void store.updateMachine(machineKey);
  });
}

export function confirmRestart(app: AppCtx, machineKey: string) {
  const { openPick, state, store } = app;
  const name = state.machines.get(machineKey)?.info?.name ?? "machine";
  const busy = runningTurns(app, machineKey);
  openPick(`Restart the daemon on ${name}?`, [
    { id: "no", label: "Cancel" },
    { id: "yes", label: "Restart now", hint: busy ? `${busy} running turn${busy === 1 ? "" : "s"} will be interrupted` : "threads keep their history" },
  ], (id) => {
    store.setOverlay(null);
    if (id === "yes") void store.restartMachine(machineKey);
  });
}
