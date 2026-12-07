/**
 * The model picker: what the row under the cursor names, and the two
 * screens that choose a model and then where it applies.
 */
import { type ModelHover, modelSourceLabel, CLEAR_MODEL, CLEAR_MODEL_ROW, modelScopeTitle, modelScopes, modelScopeOption, type ModelScope } from "@covey/client";
import { type ModelTarget, machineFleet, fleetMachines, machineLabel, fleetsOf, modelScopeFacts } from "../store.js";
import { KNOWN_MODELS, modelVersion, defaultModelName, modelIsCurrent, modelLabel, type ModelSource, type ModelChoice, threadModel } from "@covey/protocol";
import type { AppCtx } from "./model.js";

/**
 * What a model is chosen for: the row under the sidebar cursor when it is a
 * thread, a project, a fleet or a machine, else the open thread. The row
 * decides which scopes the second screen offers (`modelScopes`).
 */
export function modelSubject(app: AppCtx): { hover: ModelHover; target: ModelTarget } | null {
  const { currentRow, rowContext, state } = app;
  const r = currentRow;
  const at = (machine: string) => machineFleet(state, machine);
  if (r?.kind === "thread" && r.thread) return { hover: "thread", target: { machine: r.machine, fleet: at(r.machine), projectId: r.thread.projectId, threadId: r.thread.id } };
  if (r?.kind === "project") {
    const c = rowContext(r);
    if (c.machine && c.projectId) return { hover: "project", target: { machine: c.machine, fleet: at(c.machine), projectId: c.projectId } };
  }
  if (r?.kind === "machine" && r.machine) return { hover: "machine", target: { machine: r.machine, fleet: at(r.machine) } };
  if ((r?.kind === "fleet" || r?.kind === "machines") && r.fleet) {
    const keys = fleetMachines(state, r.fleet);
    const live = keys.find((k) => state.machines.get(k)?.conn === "connected") ?? keys[0];
    if (live) return { hover: "fleet", target: { machine: live, fleet: r.fleet } };
  }
  const v = state.view;
  if (v?.thread) return { hover: "thread", target: { machine: v.machine, fleet: at(v.machine), projectId: v.thread.projectId, threadId: v.thread.id } };
  return null;
}

export function modelSubjectName(app: AppCtx, x: { hover: ModelHover; target: ModelTarget }): string {
  const { state } = app;
  return x.hover === "thread" ? "this thread" : x.hover === "project" ? "this project"
    : x.hover === "machine" ? machineLabel(state, x.target.machine) : `the ${x.target.fleet} fleet`;
}

/** A model in the words the picker uses: the version when Claude Code gives one. */
export function modelName(app: AppCtx, machine: string, id: string | null): string {
  const { state } = app;
  const info = state.machines.get(machine)?.info;
  const models = info?.models ?? KNOWN_MODELS;
  // The line beside it says where the model came from, so this names the
  // model alone: what Claude Code's own default resolves to on that machine.
  if (!id) return defaultModelName(info?.claudeDefaultModel, models) || "Claude Code's default";
  return modelVersion(models.find((m) => modelIsCurrent(m, id))) || modelLabel(id, models);
}

/** The model the subject runs now, and which choice decided it. */
export function modelNow(app: AppCtx, x: { hover: ModelHover; target: ModelTarget }): { model: string | null; from: ModelSource; name: string } {
  const { state } = app;
  const m = state.machines.get(x.target.machine);
  const t = x.target.threadId ? (m?.threads.get(x.target.threadId) ?? (state.view?.thread?.id === x.target.threadId ? state.view.thread : undefined)) : undefined;
  const p = x.target.projectId ? m?.projects.get(x.target.projectId) : undefined;
  const r = threadModel(x.hover === "thread" ? t : null, x.hover === "thread" || x.hover === "project" ? p : null, m?.info?.settings);
  return { ...r, name: modelName(app, x.target.machine, r.model) };
}

/**
 * Choose a model, then where it applies. Two screens on purpose: the
 * second says in words what the choice reaches and what it takes back.
 */
export function openModelFlow(app: AppCtx, x: { hover: ModelHover; target: ModelTarget }) {
  const { openPick, state, store } = app;
  const info = state.machines.get(x.target.machine)?.info;
  const models = info?.models ?? KNOWN_MODELS;
  const now = modelNow(app, x);
  // With no choice made, the row that makes no choice is the one in force
  // (#325). The title already names the model that Claude Code's default runs.
  const fleets = fleetsOf(state).filter((f) => fleetMachines(state, f).length > 0).length;
  openPick(`Model for ${modelSubjectName(app, x)} — now ${now.name}, ${modelSourceLabel(now.from)}`,
    [
      ...models.map((k) => ({ id: k.id, label: k.label, hint: modelIsCurrent(k, now.model) ? "current" : modelHint(k) })),
      // Last, so an enter pressed too soon picks a model rather than
      // takes a choice away. The second screen says what then decides.
      { id: CLEAR_MODEL, ...CLEAR_MODEL_ROW, ...(now.model === null ? { hint: `current · ${CLEAR_MODEL_ROW.hint}` } : {}) },
    ],
    (mid) => {
      const model = mid === CLEAR_MODEL ? null : mid;
      const name = model === null ? null : modelName(app, x.target.machine, model);
      const facts = modelScopeFacts(state, x.target);
      openPick(modelScopeTitle(name), modelScopes(x.hover, fleets).map((sc) => ({ id: sc, ...modelScopeOption(sc, facts, model === null) })), (sc) => {
        store.setOverlay(null);
        void store.applyModel(sc as ModelScope, x.target, model, name, facts);
      });
    });
}

/**
 * The hint beside a row of the model picker: the version when the label does
 * not already say it, else Claude Code's one line about the model.
 */
export function modelHint(k: ModelChoice): string {
  const version = modelVersion(k);
  if (version && version !== k.label) return version;
  const blurb = k.description?.split(" · ").pop()?.trim();
  return blurb && blurb !== version ? blurb : k.id;
}
