/**
 * The decision model (#206): a small model the daemon asks before it wakes a
 * thread for a mechanical job.
 *
 * It is an optimisation and never a gate. Every failure here — no key, a
 * timeout, an answer nobody can read — comes back as `null`, and the caller
 * then does what covey did before: it sends the turn.
 *
 * **No provider is fixed.** A reader sets a provider (the shape of the API), a
 * base URL, a model name and the name of a secret. Two shapes exist: the
 * OpenAI one and the Anthropic one. A model that speaks either is reachable.
 *
 * **The model never picks a command.** It answers one of two words. What the
 * daemon runs when the answer is `do` is fixed in code (`behind.ts`).
 */
import type { DecisionSettings } from "@covey/protocol";

/** A bound and not a budget: a decision that takes longer is a turn sent. */
export const DECISION_TIMEOUT_MS = 20_000;

export interface Verdict {
  action: "do" | "wake";
  why: string;
}

export interface AskOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** The URL of the chat endpoint for each API shape. */
export function endpointOf(cfg: Pick<DecisionSettings, "provider" | "baseUrl">): string {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const path = cfg.provider === "anthropic" ? "messages" : "chat/completions";
  return /\/v1$/.test(base) ? `${base}/${path}` : `${base}/v1/${path}`;
}

/** True when the record names everything a call needs. */
export function decisionReady(cfg: DecisionSettings | null | undefined): cfg is DecisionSettings {
  return !!cfg && cfg.baseUrl !== "" && cfg.model !== "" && cfg.secret !== "";
}

/** The parts of an answer that are read. Either API shape, and nothing is trusted. */
interface AnswerShape {
  content?: { text?: unknown }[];
  choices?: { message?: { content?: unknown } }[];
}

/** One question to the model. Throws a one-line reason on any failure. */
export async function askModel(cfg: DecisionSettings, key: string, system: string, user: string, opts: AskOptions = {}): Promise<string> {
  const doFetch = opts.fetch ?? fetch;
  const url = endpointOf(cfg);
  const anthropic = cfg.provider === "anthropic";
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (anthropic) { headers["x-api-key"] = key; headers["anthropic-version"] = "2023-06-01"; }
  else headers.authorization = `Bearer ${key}`;
  const body = anthropic
    ? { model: cfg.model, max_tokens: 200, temperature: 0, system, messages: [{ role: "user", content: user }] }
    : { model: cfg.model, max_tokens: 200, temperature: 0, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
  const res = await doFetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(opts.timeoutMs ?? DECISION_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`the decision model answered ${res.status}`);
  const json = (await res.json()) as AnswerShape;
  const text = anthropic
    ? (Array.isArray(json?.content) ? json.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("") : "")
    : json?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || text.trim() === "") throw new Error("the decision model answered with no text");
  return text;
}

/**
 * Read the answer. It asks for one JSON object; a model wraps that in prose or
 * a fence often enough that the first object in the text is the one read.
 * Anything else is no verdict.
 */
export function parseVerdict(text: string): Verdict | null {
  const open = text.indexOf("{");
  const close = text.lastIndexOf("}");
  if (open === -1 || close <= open) return null;
  try {
    const v = JSON.parse(text.slice(open, close + 1)) as { action?: unknown; why?: unknown };
    if (v.action !== "do" && v.action !== "wake") return null;
    return { action: v.action, why: typeof v.why === "string" ? v.why.slice(0, 300) : "" };
  } catch {
    return null;
  }
}

/** Ask and read in one step. `null` is any failure, and the caller sends the turn. */
export async function decide(cfg: DecisionSettings, key: string, system: string, facts: unknown, opts: AskOptions = {}): Promise<Verdict | null> {
  try {
    return parseVerdict(await askModel(cfg, key, system, JSON.stringify(facts), opts));
  } catch {
    return null;
  }
}
