/**
 * One choice on a settings sheet, as the command it stands for (issue #168).
 *
 * `@covey/web`'s `state.ts` decides what a sheet *says* — its rows, its choices,
 * which one is ticked — and both clients read that. What it does not decide is
 * the command, because a command is the one thing a client must say for itself.
 * The page's own mapping is in its `main.ts`; this is the same mapping, and the
 * two have to stay in step.
 *
 * Its own file, with no React Native in it, so node can test it. That is the
 * whole reason it is not in `store.ts`.
 */
import type { Command, DecisionProvider, DecisionSettings, PermissionMode } from "@covey/protocol";
import { DECISION_HOSTS, DEFAULT_DECISION_SECRET, budgetValue } from "@covey/client";
import type { SheetTarget } from "@covey/web";

/**
 * The command one choice on a sheet stands for, or null when the page names no
 * setting. Kept beside the store rather than in `@covey/web` because it is a
 * command, and a command is the one thing a client must say for itself.
 */
export function sheetCommand(target: SheetTarget, page: string, id: string): Command | null {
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
    case "live": return { type: "machine.settings", maxLiveSessions: budgetValue(id) };
    case "idle": return { type: "machine.settings", sessionIdleMinutes: budgetValue(id) };
    // The decision model (#206): the same three choices the page maps.
    case "dec:provider": return { type: "machine.settings", decisions: { provider: id as DecisionProvider } };
    case "dec:threshold": return { type: "machine.settings", decisions: { threshold: Number(id) } };
    case "dec:behind": return { type: "machine.settings", decisions: { behind: id === "on" } };
    case "dec:reviewPass": return { type: "machine.settings", decisions: { reviewPass: id === "on" } };
    default: return null;
  }
}

/** The text fields of the decision model's page (#206). The page asks with `prompt()`; this app has a page with a field. */
export type DecisionField = "baseUrl" | "model" | "secret" | "key";

/** Which text field a row id names, or null for any other row. */
export function decisionField(id: string): DecisionField | null {
  const f = id.startsWith("dec:") ? id.slice(4) : "";
  return f === "baseUrl" || f === "model" || f === "secret" || f === "key" ? f : null;
}

/** What the field page says: its title, what the field starts as, and whether to hide what is typed. */
export function decisionFieldPage(field: DecisionField, d: DecisionSettings | null | undefined): { title: string; initial: string; secure: boolean } {
  const host = DECISION_HOSTS.find((h) => h.id === d?.provider);
  const name = d?.secret || DEFAULT_DECISION_SECRET;
  switch (field) {
    case "baseUrl": return { title: "Base URL of the API, without the path", initial: d?.baseUrl || host?.baseUrl || "", secure: false };
    case "model": return { title: "The model's name", initial: d?.model || host?.model || "", secure: false };
    case "secret": return { title: "Name of the machine secret that holds the key", initial: name, secure: false };
    case "key": return { title: `Key for ${name}. It stays on the machine.`, initial: "", secure: true };
  }
}

/** The command a field's text stands for, or null when the text is empty. */
export function decisionFieldCommand(field: DecisionField, text: string, d: DecisionSettings | null | undefined): Command | null {
  const v = text.trim();
  if (!v) return null;
  if (field === "key") return { type: "machine.setSecrets", secrets: [{ key: d?.secret || DEFAULT_DECISION_SECRET, value: v }] };
  return { type: "machine.settings", decisions: { [field]: v } };
}
