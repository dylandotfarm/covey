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

export const DEFAULT_DECISION_SECRET = "JEV_API_KEY";

/**
 * The hosts covey can ask, with the words a reader sees and the values a form
 * may offer as a start. A suggestion is never written for the reader: the
 * record holds what the reader set.
 */
export const DECISION_HOSTS: { id: DecisionProvider; label: string; hint: string; baseUrl: string; model: string }[] = [
  { id: "typesafe", label: "TypeSafe (decisions)", hint: "POST /v1/systemone, a bearer key", baseUrl: "https://api.typesafe.ai", model: "jev-latest" },
  { id: "aimlapi", label: "AI/ML API (decisions)", hint: "POST /v1/decisions, a bearer key", baseUrl: "https://api.aimlapi.com", model: "typesafe/jev" },
  { id: "openrouter", label: "OpenRouter (decisions)", hint: "POST /api/alpha/decisions, a bearer key", baseUrl: "https://openrouter.ai", model: "typesafe/jev-1.14" },
  { id: "cloudflare", label: "Cloudflare Workers AI (decisions)", hint: "POST <base>/ai/run; the base holds the account", baseUrl: "https://api.cloudflare.com/client/v4/accounts/<account id>", model: "typesafe/jev" },
  { id: "openai", label: "OpenAI-compatible chat", hint: "POST /v1/chat/completions, asked the same questions", baseUrl: "https://api.openai.com", model: "" },
  { id: "anthropic", label: "Anthropic-compatible chat", hint: "POST /v1/messages, asked the same questions", baseUrl: "https://api.anthropic.com", model: "" },
];

export type DecisionRowId = "provider" | "baseUrl" | "model" | "secret" | "key" | "behind" | "reviewPass";

export interface DecisionRow {
  id: DecisionRowId;
  label: string;
  value: string;
  hint: string;
}

export function decisionProviderLabel(p: DecisionProvider | undefined): string {
  return DECISION_HOSTS.find((x) => x.id === p)?.label ?? "not set";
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
    { id: "reviewPass", label: "Skip a review pass with no new diff", value: d?.reviewPass ? "on" : "off", hint: d?.reviewPass ? "a note says so" : missing ?? "every push wakes the reviewer" },
  ];
}

/** The switches, in the order of the rows. Each is one decision. */
export const DECISION_SWITCHES = ["behind", "reviewPass"] as const;
export type DecisionSwitch = (typeof DECISION_SWITCHES)[number];

/** The one line a client says after a switch is turned on. */
export function decisionOnNote(name: string, which: DecisionSwitch = "behind"): string {
  if (which === "reviewPass") return `${name}: when the author pushes and the diff of the pull request is the same, the reviewer is not woken. A push that changes the diff always wakes it.`;
  return `${name}: when a branch is behind and the merge is clean, the daemon merges the base and pushes the branch. It never merges a pull request.`;
}
