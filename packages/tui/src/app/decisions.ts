/**
 * The "Decision model" page of a machine's control panel (#206).
 *
 * The rows and their words are `decisionRows` in `@covey/client`, which the
 * page and the phone read too. This file only maps one pick to one prompt.
 * Every write goes to the machine the panel is about, because the key lives
 * there and nowhere else.
 */
import { DECISION_HOSTS, DEFAULT_DECISION_SECRET, decisionMissing, decisionOnNote, decisionRows, thresholdChoices, type DecisionRowId } from "@covey/client";
import { secretKeyError, type DecisionProvider } from "@covey/protocol";
import type { AppCtx } from "./model.js";
import type { MachinePanelCtx } from "./settings.js";

export function decisionsPage(app: AppCtx, ctx: MachinePanelCtx) {
  const { openPick, store } = app;
  const { machineKey, info } = ctx;
  const d = ctx.settings.decisions ?? null;
  const rows = decisionRows(d, info.decisionKeySet);
  const done = (p: Promise<string | null>) => void p.then((err) => { if (!err) store.notify(`${info.name}: saved`, "success"); });
  openPick(`Decision model on ${info.name}`, rows.map((r) => ({ id: r.id, label: `${r.label}: ${r.value}`, hint: r.hint })), (id) => {
    store.setOverlay(null);
    pickRow(app, ctx, id as DecisionRowId, done);
  });
}

function pickRow(app: AppCtx, ctx: MachinePanelCtx, id: DecisionRowId, done: (p: Promise<string | null>) => void) {
  const { openInput, openPick, openSecretInput, store } = app;
  const { machineKey, info } = ctx;
  const d = ctx.settings.decisions ?? null;
  const again = () => decisionsPage(app, ctx);
  // A start for the field, taken from the host the reader chose; never written unasked.
  const host = DECISION_HOSTS.find((h) => h.id === d?.provider);
  const suggest = { baseUrl: host?.baseUrl ?? "", model: host?.model ?? "" };
  const text = (title: string, field: "baseUrl" | "model", initial: string, placeholder: string) =>
    openInput(title, (v) => { store.setOverlay(null); done(store.setMachineDecisions(machineKey, { [field]: v.trim() })); }, initial || suggest[field], placeholder, again);
  switch (id) {
    case "provider":
      return openPick("Which API does the model speak?", DECISION_HOSTS.map((p) => ({ id: p.id, label: p.label, hint: p.id === d?.provider ? "current" : p.hint })), (pid) => {
        store.setOverlay(null);
        done(store.setMachineDecisions(machineKey, { provider: pid as DecisionProvider }));
      }, undefined, again);
    case "threshold":
      return openPick("Act when the model is sure to at least", thresholdChoices(d).map((c) => ({ id: c.id, label: c.label, hint: c.current ? "current" : c.hint })), (tid) => {
        store.setOverlay(null);
        done(store.setMachineDecisions(machineKey, { threshold: Number(tid) }));
      }, undefined, again);
    case "baseUrl": return text("Base URL of the API, without the path", "baseUrl", d?.baseUrl ?? "", "https://api.example.com");
    case "model": return text("The model's name", "model", d?.model ?? "", "the model's own name");
    case "secret":
      return openInput("Name of the machine secret that holds the key", (v) => {
        store.setOverlay(null);
        const name = v.trim();
        const bad = secretKeyError(name);
        if (bad) return void store.notify(bad, "error");
        done(store.setMachineDecisions(machineKey, { secret: name }));
      }, d?.secret ?? DEFAULT_DECISION_SECRET, DEFAULT_DECISION_SECRET, again);
    case "key":
      return openSecretInput(`Key for ${d?.secret ?? DEFAULT_DECISION_SECRET} on ${info.name}`, (v) => {
        store.setOverlay(null);
        if (!v.trim()) return void store.notify("the key is unchanged: it needs a value", "error");
        done(store.setMachineKey(machineKey, d?.secret ?? DEFAULT_DECISION_SECRET, v.trim()));
      }, "paste it; the characters stay hidden", again);
    case "behind":
    case "reviewPass": {
      const on = !(d?.[id] === true);
      const missing = on ? decisionMissing(d, info.decisionKeySet) : null;
      if (missing) return void store.notify(`${info.name}: ${missing} first`, "error");
      store.setOverlay(null);
      done(store.setMachineDecisions(machineKey, { [id]: on }));
      if (on) store.notify(decisionOnNote(info.name, id));
      return;
    }
  }
}
