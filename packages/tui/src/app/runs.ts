/**
 * The run panel: start a run, dispatch it, and the keys that send, move,
 * mark and add to its members.
 */
import { parseTaskList, withIssueTitles, firstUnmet } from "../run.js";
import { type RunTask, type Run, type RunMember, runMemberStateLabel, type RunMemberState } from "@covey/protocol";
import { truncate } from "../lines.js";
import { projectPool } from "@covey/client";
import { type Overlay, type PickOption, machineFleet } from "../store.js";
import type { AppCtx, AppKey } from "./model.js";
import { project } from "./projects.js";

/** The states the operator sets by hand in the run panel, in `t`'s order. */
const MEMBER_STATES: RunMemberState[] = ["working", "review", "blocked", "merged", "withdrawn", "dispatched", "planned"];

const MEMBER_STATE_HINT: Record<RunMemberState, string> = {
  planned: "placed, not started",
  dispatched: "the brief was sent",
  working: "its thread is at work",
  review: "there is a change to read",
  merged: "landed on main",
  blocked: "waiting on something else — not an error",
  withdrawn: "the task was cancelled; the work still counted",
};

/**
 * Start a run: one request from the operator becomes many threads, one task
 * each, across the machines that can do the work.
 *
 * Nothing is dispatched here. The run is placed and shown, and the operator
 * reads the placement and may move a member before any agent starts.
 */
export function startRun(app: AppCtx) {
  const { contextMachine, contextProject, openInput, store } = app;
  const machine = contextMachine;
  const projectId = contextProject;
  const p = project(app, machine, projectId);
  if (!machine || !projectId || !p) { store.notify("select a project first — a run works in one repository", "error"); return; }
  // The notice above was already the sentence; this is the test behind it.
  // A run in a local project would put every member in the project's one
  // directory, with no branch and no worktree between them, and the damage
  // would be done before any refusal arrived. The daemon refuses it too.
  if (p.kind === "local") { store.notify(`${p.title} is a local project: a run needs a repository, because every member works on a branch of its own`, "error"); return; }
  openInput(`Tasks for a run in ${p.title}`, (v) => {
    const tasks = parseTaskList(v);
    if (tasks.length === 0) { store.notify("no tasks — give issue numbers, or one task each separated by ;", "error"); return; }
    openInput("What is this run for?", (goal) => {
      store.setOverlay(null);
      void beginRun(app, machine, projectId, goal.trim() || `${tasks.length} tasks in ${p.title}`, tasks);
    }, "", `the goal all ${tasks.length} members share`);
  }, "", "44 45 46 — or: Fix the wheel os=darwin; Write the docs");
}

/** Read the issue titles, then place the tasks and write the record. */
export async function beginRun(app: AppCtx, machine: string, projectId: string, goal: string, tasks: RunTask[]) {
  const { setOvCursor, store } = app;
  const p = project(app, machine, projectId);
  const numbers = tasks.map((t) => t.issue).filter((n): n is number => n !== null);
  let full = tasks;
  if (numbers.length > 0) {
    store.notify(`reading ${numbers.length} issue${numbers.length === 1 ? "" : "s"}…`);
    const { issues, error } = await store.runIssues(machine, projectId, numbers);
    full = withIssueTitles(tasks, issues);
    if (error) store.notify(error, "error");
  }
  setOvCursor(0);
  await store.createRun({ machine, name: truncate(goal, 48), goal, tasks: full, pool: p ? projectPool(p) : null });
}

/** Come back to the run panel after a pick, with the cursor where it was. */
export function backToRun(app: AppCtx, ov: Extract<Overlay, { kind: "run" }>, at: number) {
  const { setOvCursor, setOvFilter, store } = app; store.setOverlay(ov); setOvFilter(""); setOvCursor(at); }

/**
 * The run panel's keys. The list is the run's members in order, so the row
 * under the cursor and the row a key acts on are the same array — the same
 * rule the sidebar and the browser follow.
 */
export function handleRunKey(app: AppCtx, ov: Extract<Overlay, { kind: "run" }>, input: string, key: AppKey) {
  const { openInput, openPick, ovCursor, setOvCursor, store } = app;
  const run = store.run(ov.machine, ov.runId);
  if (!run) { store.setOverlay(null); return; }
  const at = Math.max(0, Math.min(run.members.length - 1, ovCursor));
  const m = run.members[at];
  if (key.upArrow || input === "k") return setOvCursor(() => Math.max(0, at - 1));
  if (key.downArrow || input === "j") return setOvCursor(() => Math.min(run.members.length - 1, at + 1));
  if (input === " ") {
    if (!m) return;
    const marked = new Set(ov.marked);
    if (marked.has(m.id)) marked.delete(m.id); else marked.add(m.id);
    return store.setOverlay({ ...ov, marked });
  }
  if (key.return) {
    if (!m?.threadId) { store.notify("that member has no thread yet — press d to dispatch the run", "error"); return; }
    const mk = store.machineKeyOf(m.machineId);
    if (!mk) { store.notify(`${store.machineNameOf(m.machineId)} is not connected`, "error"); return; }
    store.setOverlay(null);
    void store.select({ machine: mk, threadId: m.threadId });
    store.setFocus("composer");
    return;
  }
  if (input === "d") return dispatchRun(app, ov, run);
  if (input === "s") return sendToRun(app, ov, run, at);
  if (input === "p") return void store.refreshPullRequests(ov.machine, ov.runId);
  if (input === "m" && m) return moveMember(app, ov, run, m, at);
  if (input === "t" && m) return setMemberState(app, ov, run, m, at);
  if (input === "a") return addTaskToRun(app, ov, run, at);
  if (input === "D" && m && !m.threadId) {
    // A member that never started can simply go. One that did is withdrawn,
    // because its thread did work that the record should keep.
    return openPick(`Drop ${m.task.key} from the run?`, [
      { id: "no", label: "Cancel" },
      { id: "yes", label: "Drop it — it was never dispatched" },
    ], (id) => { backToRun(app, ov, at); if (id === "yes") void store.threadCommand({ type: "run.member.remove", runId: run.id, memberId: m.id }, ov.machine); }, undefined, () => backToRun(app, ov, at));
  }
  if (input === "r") return openInput("Rename run", (v) => { backToRun(app, ov, at); if (v.trim()) void store.threadCommand({ type: "run.update", runId: run.id, name: v.trim() }, ov.machine); }, run.name, undefined, () => backToRun(app, ov, at));
}

/**
 * Dispatch, behind a confirmation. This starts real Claude sessions and real
 * git worktrees on other people's machines, so it says how many and where
 * before it does.
 */
export function dispatchRun(app: AppCtx, ov: Extract<Overlay, { kind: "run" }>, run: Run) {
  const { openPick, store } = app;
  const todo = run.members.filter((m) => m.state === "planned" && !m.threadId);
  if (todo.length === 0) { store.notify("every member is already dispatched", "error"); return; }
  const byMachine = new Map<string, number>();
  for (const m of todo) { const n = store.machineNameOf(m.machineId); byMachine.set(n, (byMachine.get(n) ?? 0) + 1); }
  const where = [...byMachine].map(([n, c]) => `${c} on ${n}`).join(" · ");
  openPick(`Dispatch ${todo.length} member${todo.length === 1 ? "" : "s"}?`, [
    { id: "no", label: "Cancel", hint: "m moves a member first" },
    { id: "yes", label: `Start ${todo.length} thread${todo.length === 1 ? "" : "s"}, one worktree each`, hint: where },
  ], (id) => {
    backToRun(app, ov, 0);
    if (id === "yes") void store.dispatchRun(ov.machine, ov.runId);
  }, undefined, () => backToRun(app, ov, 0));
}

/**
 * Send the same message to every member, to the marked ones, or to one.
 *
 * The operator of 2026-09-16 sent the same correction to fifteen threads four
 * separate times, each one a hand-written loop over thread ids.
 */
export function sendToRun(app: AppCtx, ov: Extract<Overlay, { kind: "run" }>, run: Run, at: number) {
  const { openInput, openPick, store } = app;
  const live = run.members.filter((m) => m.threadId && m.state !== "withdrawn");
  const marked = run.members.filter((m) => ov.marked.has(m.id) && m.threadId);
  const one = run.members[at];
  const opts: PickOption[] = [];
  if (live.length > 0) opts.push({ id: "all", label: `Every member (${live.length})`, hint: "the whole run" });
  if (marked.length > 0) opts.push({ id: "marked", label: `The ${marked.length} marked`, hint: marked.map((m) => m.task.key).join(" ") });
  if (one?.threadId) opts.push({ id: "one", label: `Only ${one.task.key}`, hint: truncate(one.task.title, 40) });
  if (opts.length === 0) { store.notify("no member has a thread yet", "error"); return; }
  openPick("Send a message to…", opts, (id) => {
    const to = id === "all" ? live : id === "marked" ? marked : one ? [one] : [];
    openInput(`Message to ${to.length} member${to.length === 1 ? "" : "s"}`, (text) => {
      backToRun(app, ov, at);
      if (text.trim()) void store.sendToRun(ov.machine, ov.runId, to.map((m) => m.id), text);
    }, "", "they all get this, verbatim", () => backToRun(app, ov, at));
  }, undefined, () => backToRun(app, ov, at));
}

/** Move a member to another machine, before it has a thread. */
export function moveMember(app: AppCtx, ov: Extract<Overlay, { kind: "run" }>, run: Run, m: RunMember, at: number) {
  const { openPick, state, store } = app;
  if (m.threadId) { store.notify("this member already has a thread — withdraw it instead of moving it", "error"); return; }
  // The fleet of the machine the run is on, which is the same list
  // `Store.moveMember` places against. Without it the pick offers a machine
  // of another fleet and the store then refuses it, reporting "no checkout"
  // about a machine that holds one.
  const machines = store.placementMachines(runRepository(app, run), machineFleet(state, ov.machine));
  if (machines.length < 2) { store.notify("no other machine in this fleet has a checkout of this project", "error"); return; }
  openPick(`Move ${m.task.key} to…`, machines.map((x) => ({
    id: x.machineId,
    label: x.name,
    // The requirement it fails is why the rule did not put the task here, so
    // it is what the operator needs to see before overriding the rule.
    hint: [x.machineId === m.machineId ? "here now" : "", `${x.cpuCount} cores`, firstUnmet(x, m.task) ? `misses ${firstUnmet(x, m.task)!.value}` : ""].filter(Boolean).join(" · "),
  })), (id) => {
    backToRun(app, ov, at);
    void store.moveMember(ov.machine, run.id, m.id, id);
  }, undefined, () => backToRun(app, ov, at));
}

/** The states an operator sets by hand. `blocked` is not an error. */
export function setMemberState(app: AppCtx, ov: Extract<Overlay, { kind: "run" }>, run: Run, m: RunMember, at: number) {
  const { openInput, openPick, store } = app;
  const opts: PickOption[] = MEMBER_STATES.map((s) => ({ id: s, label: runMemberStateLabel(s), hint: s === m.state ? "current" : MEMBER_STATE_HINT[s] }));
  openPick(`${m.task.key} — state`, opts, (id) => {
    const next = id as RunMemberState;
    // A blocked member is blocked *on* something, and a withdrawn one was
    // withdrawn *for* a reason. Both are worth a sentence; neither is an error.
    if (next === "blocked" || next === "withdrawn") {
      openInput(next === "blocked" ? `${m.task.key} — blocked on what?` : `${m.task.key} — withdrawn why?`, (note) => {
        backToRun(app, ov, at);
        void store.patchMember(ov.machine, run.id, m.id, { state: next, note: note.trim() || null });
      }, m.note ?? "", "one sentence", () => backToRun(app, ov, at));
      return;
    }
    backToRun(app, ov, at);
    void store.patchMember(ov.machine, run.id, m.id, { state: next });
  }, undefined, () => backToRun(app, ov, at));
}

/** Add a task to a run in flight, without tearing the run down. */
export function addTaskToRun(app: AppCtx, ov: Extract<Overlay, { kind: "run" }>, run: Run, at: number) {
  const { openInput, store } = app;
  openInput("Add a task", (v) => {
    const tasks = parseTaskList(v);
    if (tasks.length === 0) { backToRun(app, ov, at); return; }
    backToRun(app, ov, at);
    void store.addTasks(ov.machine, run.id, tasks);
  }, "", "an issue number, or a line of text", () => backToRun(app, ov, at));
}

/** The pool a run works in, from the project its first member is in. */
export function runRepository(app: AppCtx, run: Run): string | null {
  const { state, store } = app;
  for (const m of run.members) {
    const mk = store.machineKeyOf(m.machineId);
    const p = mk && m.projectId ? state.machines.get(mk)?.projects.get(m.projectId) : null;
    if (p) return projectPool(p);
  }
  return null;
}
