/**
 * The "decision model" page (#206), as words and rows, for every client.
 *
 * The terminal's pick, the page's sheet and the phone all show the same six
 * rows, and one place says what each reads. A client adds its own parts - a
 * prompt, a choice - and never a second copy of the words.
 *
 * The record is a provider, a base URL, a model and the name of a secret, set
 * the way the main model is set. The key is a machine secret and is never
 * here: a row says whether it is set and never what it is.
 */
import type { DecisionProvider, DecisionSettings } from "@covey/protocol";

export const DEFAULT_DECISION_SECRET = "DECISION_API_KEY";

/** The API shapes covey can speak, with the words a reader sees. */
export const DECISION_PROVIDERS: { id: DecisionProvider; label: string; hint: string }[] = [
  { id: "openai", label: "OpenAI-compatible", hint: "POST /v1/chat/completions, a bearer key" },
  { id: "anthropic", label: "Anthropic-compatible", hint: "POST /v1/messages, an x-api-key header" },
];

export type DecisionRowId = "provider" | "baseUrl" | "model" | "secret" | "key" | "behind";

export interface DecisionRow {
  id: DecisionRowId;
  label: string;
  value: string;
  hint: string;
}

export function decisionProviderLabel(p: DecisionProvider | undefined): string {
  return DECISION_PROVIDERS.find((x) => x.id === p)?.label ?? "OpenAI-compatible";
}

/** What a switch needs before it may be on, or null when it has it all. */
export function decisionMissing(d: DecisionSettings | null | undefined, keySet: boolean | undefined): string | null {
  if (!d || d.baseUrl === "") return "set the base URL";
  if (d.model === "") return "set the model";
  if (keySet !== true) return `set the key (${d.secret || DEFAULT_DECISION_SECRET})`;
  return null;
}

export function decisionRows(d: DecisionSettings | null | undefined, keySet: boolean | undefined): DecisionRow[] {
  const missing = decisionMissing(d, keySet);
  return [
    { id: "provider", label: "API", value: decisionProviderLabel(d?.provider), hint: "which API shape the model speaks" },
    { id: "baseUrl", label: "Base URL", value: d?.baseUrl || "not set", hint: "without the path" },
    { id: "model", label: "Model", value: d?.model || "not set", hint: "the model's own name" },
    { id: "secret", label: "Key name", value: d?.secret || DEFAULT_DECISION_SECRET, hint: "the machine secret that holds the key" },
    { id: "key", label: "Key", value: keySet === true ? "set" : keySet === false ? "not set" : "unknown", hint: "kept on this machine only" },
    { id: "behind", label: "Merge the base when behind", value: d?.behind ? "on" : "off", hint: d?.behind ? "the daemon does it; a note says so" : missing ?? "a branch that is behind gets a turn" },
  ];
}

/** The one line a client says after a switch is turned on. */
export function decisionOnNote(name: string): string {
  return `${name}: when a branch is behind and the merge is clean, the daemon merges the base and pushes the branch. It never merges a pull request.`;
}
