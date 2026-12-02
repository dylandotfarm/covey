/**
 * The environment panel of a project or a thread (#126), and its keys.
 */
import { type Overlay, groupOfProject, type SidebarRow, secretPanelKeys } from "../store.js";
import { secretKeyError } from "@covey/protocol";
import type { AppCtx, AppKey } from "./model.js";

export function backToSecrets(app: AppCtx, ov: Extract<Overlay, { kind: "secrets" }>, at: number) {
  const { setOvCursor, setOvFilter, store } = app; store.setOverlay(ov); setOvFilter(""); setOvCursor(at); }

/**
 * The environment a project's threads work in — `e` on a project row, and
 * the `Environment` row of the command palette (#126).
 *
 * The panel writes to every machine of the pool, so the same repository
 * works the same wherever a thread of it runs. The pool comes from
 * `groupOfProject`, which is where the sidebar row's own `pool` comes from,
 * so the two faces write to the same machines. A project with no group is
 * one the client has not got the record for.
 */
export function projectSecrets(app: AppCtx, machine?: string, projectId?: string) {
  const { setOvCursor, state, store } = app;
  const g = machine && projectId ? groupOfProject(state, machine, projectId) : null;
  if (!g) { store.notify("select a project first — an environment belongs to one", "error"); return; }
  setOvCursor(0);
  store.setOverlay({
    kind: "secrets", scope: "project", title: `Secrets — ${g.title}`,
    targets: g.members.map((x) => ({ machine: x.machine, ownerId: x.projectId })),
  });
}

/**
 * The environment a project's threads work in, or one thread's own — `e` on
 * a sidebar row (#126).
 */
export function openSecrets(app: AppCtx, row: SidebarRow) {
  const { setOvCursor, store } = app;
  if (row.kind === "project" && row.project) return projectSecrets(app, row.machine, row.project.id);
  if (row.kind === "thread" && row.thread) {
    setOvCursor(0);
    store.setOverlay({
      kind: "secrets", scope: "thread", title: `Secrets — ${row.thread.title}`,
      targets: [{ machine: row.machine, ownerId: row.thread.id }],
    });
  }
}

/**
 * The secrets panel's keys. The list is the names the renderer paints, in
 * the same order, so the row under the cursor is the row a key acts on —
 * the rule the run panel and the sidebar both follow.
 *
 * A value is never read back, because covey keeps no way to read one: enter
 * writes a new value over the old, it does not edit it.
 */
export function handleSecretsKey(app: AppCtx, ov: Extract<Overlay, { kind: "secrets" }>, input: string, key: AppKey) {
  const { openInput, openPick, openSecretInput, ovCursor, setOvCursor, state, store } = app;
  const keys = secretPanelKeys(state, ov);
  const at = Math.min(ovCursor, Math.max(0, keys.length - 1));
  const name = keys[at];
  const write = (k: string, value: string | null, cursor: number) => {
    backToSecrets(app, ov, cursor);
    void store.setSecrets(ov.scope, ov.targets, [{ key: k, value }]);
  };
  const askValue = (k: string, title: string) => openSecretInput(
    title,
    (v) => {
      if (!v) { backToSecrets(app, ov, at); return store.notify(`${k} is unchanged: a secret needs a value`, "error"); }
      write(k, v, Math.max(0, keys.includes(k) ? keys.indexOf(k) : keys.filter((x) => x < k).length));
    },
    "paste it whole — the characters stay hidden, newlines and all",
    () => backToSecrets(app, ov, at),
  );
  if (key.upArrow || input === "k") return setOvCursor(() => Math.max(0, at - 1));
  if (key.downArrow || input === "j") return setOvCursor(() => Math.min(keys.length - 1, at + 1));
  if (input === "a") {
    return openInput("New secret: the name", (k) => {
      const bad = secretKeyError(k.trim());
      if (bad) { backToSecrets(app, ov, at); return store.notify(bad, "error"); }
      askValue(k.trim(), `Value for ${k.trim()}`);
    }, "", "STRIPE_KEY", () => backToSecrets(app, ov, at));
  }
  if (!name) return;
  if (key.return) return askValue(name, `New value for ${name}`);
  if (input === "D") {
    return openPick(`Remove ${name}?`, [
      { id: "no", label: "Cancel" },
      { id: "yes", label: ov.scope === "project" ? `Remove ${name} from this project on ${ov.targets.length} machine${ov.targets.length === 1 ? "" : "s"}` : `Remove ${name} from this thread` },
    ], (id) => {
      if (id === "yes") write(name, null, Math.max(0, at - 1));
      else backToSecrets(app, ov, at);
    }, undefined, () => backToSecrets(app, ov, at));
  }
}
