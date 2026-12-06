/**
 * The decision model (#206): a small model the daemon asks before it wakes a
 * thread for a mechanical job.
 *
 * **The interface is a decision, not a chat.** The daemon sends a `state` and
 * typed `questions` and reads typed `answers`. That is the shape of TypeSafe's
 * Jev, and it is small enough that a chat model sits behind it too: the chat
 * adapter asks the same questions and reads a constrained JSON answer.
 *
 * **No host is fixed.** A reader sets a provider (which path and body the host
 * takes), a base URL, a model name and the name of a secret. The
 * providers are in `DECISION_PROVIDERS`; `typesafe` is the maker's own API
 * (`POST /v1/systemone`, a bearer key).
 *
 * It is an optimisation and never a gate. Every failure - no key, a timeout, a
 * wrong answer - is `null` from `ask`, and the caller then sends the turn
 * covey sent before. Nothing here logs the key or a request.
 */
import type { DecisionProvider, DecisionSettings } from "@covey/protocol";

/** A bound and not a budget: a decision that takes longer is a turn sent. */
export const DECISION_TIMEOUT_MS = 20_000;


export type Question =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> };

export type Answer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence?: number; probabilities?: Record<string, number> };

export interface Decision {
  state: unknown;
  questions: Record<string, Question>;
}

export interface AskOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** True when the record names everything a call needs. */
export function decisionReady(cfg: DecisionSettings | null | undefined): cfg is DecisionSettings {
  return !!cfg && cfg.baseUrl !== "" && cfg.model !== "" && cfg.secret !== "";
}

const trimBase = (b: string) => b.replace(/\/+$/, "");
const v1 = (b: string, path: string) => (/\/v1$/.test(trimBase(b)) ? `${trimBase(b)}/${path}` : `${trimBase(b)}/v1/${path}`);

/** The URL each provider takes. Cloudflare's base holds the account: `…/client/v4/accounts/<id>`. */
export function endpointOf(cfg: Pick<DecisionSettings, "provider" | "baseUrl">): string {
  switch (cfg.provider) {
    case "typesafe": return v1(cfg.baseUrl, "systemone");
    case "aimlapi": return v1(cfg.baseUrl, "decisions");
    case "openrouter": return `${trimBase(cfg.baseUrl)}/api/alpha/decisions`;
    case "cloudflare": return `${trimBase(cfg.baseUrl)}/ai/run`;
    case "anthropic": return v1(cfg.baseUrl, "messages");
    case "openai": return v1(cfg.baseUrl, "chat/completions");
  }
}

// ---- the three decision APIs ------------------------------------------------

function decisionBody(cfg: DecisionSettings, d: Decision): unknown {
  const body = { state: d.state, questions: d.questions };
  return cfg.provider === "cloudflare" ? { model: cfg.model, input: body } : { model: cfg.model, ...body };
}

/** Cloudflare's REST answer sits in `result`; the others answer at the top. */
function answersOf(json: unknown): unknown {
  const j = json as { answers?: unknown; result?: { answers?: unknown } } | null;
  return j?.answers ?? j?.result?.answers;
}

// ---- the chat adapters ------------------------------------------------------

const CHAT_SYSTEM = [
  "You answer typed questions about a state, for a software tool.",
  'The user message is JSON with "state" and "questions". Each question has a type: "noul" (answer a number from 0 to 1, the chance the answer is yes) or "choice" (answer one key of its criteria).',
  'Reply with one JSON object and nothing else: {"answers":{"<question>":{"type":"choice","choice":"<key>","confidence":<0 to 1>}}} or {"answers":{"<question>":{"type":"noul","noul":<0 to 1>}}}.',
].join(" ");

interface ChatShape {
  content?: { text?: unknown }[];
  choices?: { message?: { content?: unknown } }[];
}

function chatRequest(cfg: DecisionSettings, key: string, d: Decision): { headers: Record<string, string>; body: unknown } {
  const user = JSON.stringify({ state: d.state, questions: d.questions });
  if (cfg.provider === "anthropic") {
    return {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: { model: cfg.model, max_tokens: 300, temperature: 0, system: CHAT_SYSTEM, messages: [{ role: "user", content: user }] },
    };
  }
  return {
    headers: { authorization: `Bearer ${key}` },
    body: { model: cfg.model, max_tokens: 300, temperature: 0, messages: [{ role: "system", content: CHAT_SYSTEM }, { role: "user", content: user }] },
  };
}

/** The first JSON object in a chat answer, which a model wraps in prose or a fence. */
function chatAnswers(provider: DecisionProvider, json: unknown): unknown {
  const j = json as ChatShape;
  const text = provider === "anthropic"
    ? (Array.isArray(j?.content) ? j.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("") : "")
    : j?.choices?.[0]?.message?.content;
  if (typeof text !== "string") return undefined;
  const open = text.indexOf("{");
  const close = text.lastIndexOf("}");
  if (open === -1 || close <= open) return undefined;
  try { return (JSON.parse(text.slice(open, close + 1)) as { answers?: unknown }).answers; } catch { return undefined; }
}

// ---- reading answers --------------------------------------------------------

const isChat = (p: DecisionProvider) => p === "openai" || p === "anthropic";
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * Check every answer against its question. A choice that is not an option of
 * the question, a missing answer and a wrong type are all a wrong answer, and
 * one wrong answer refuses the whole reply.
 */
export function readAnswers(questions: Record<string, Question>, raw: unknown): Record<string, Answer> | null {
  if (!raw || typeof raw !== "object") return null;
  const out: Record<string, Answer> = {};
  for (const [name, q] of Object.entries(questions)) {
    const a = (raw as Record<string, unknown>)[name] as Record<string, unknown> | undefined;
    if (!a || typeof a !== "object") return null;
    if (q.type === "noul") {
      if (!num(a.noul) || a.noul < 0 || a.noul > 1) return null;
      out[name] = { type: "noul", noul: a.noul };
    } else {
      if (typeof a.choice !== "string" || !Object.hasOwn(q.criteria, a.choice)) return null;
      const probabilities = a.probabilities && typeof a.probabilities === "object" ? (a.probabilities as Record<string, number>) : undefined;
      out[name] = { type: "choice", choice: a.choice, ...(num(a.confidence) ? { confidence: a.confidence } : {}), ...(probabilities ? { probabilities } : {}) };
    }
  }
  return out;
}

/**
 * Ask the questions. Throws a one-line reason on any failure, and the reason
 * holds a status and never a body, because a body may echo what was sent.
 */
export async function askDecision(cfg: DecisionSettings, key: string, d: Decision, opts: AskOptions = {}): Promise<Record<string, Answer>> {
  const doFetch = opts.fetch ?? fetch;
  const chat = isChat(cfg.provider);
  const { headers, body } = chat ? chatRequest(cfg, key, d) : { headers: { authorization: `Bearer ${key}` }, body: decisionBody(cfg, d) };
  const res = await doFetch(endpointOf(cfg), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? DECISION_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`the decision model answered ${res.status}`);
  const json: unknown = await res.json();
  const answers = readAnswers(d.questions, chat ? chatAnswers(cfg.provider, json) : answersOf(json));
  if (!answers) throw new Error("the decision model gave an answer that does not fit the questions");
  return answers;
}

/** Ask, and read nothing on failure: `null` is any failure, and the caller sends the turn. */
export async function ask(cfg: DecisionSettings, key: string, d: Decision, opts: AskOptions = {}): Promise<Record<string, Answer> | null> {
  try {
    return await askDecision(cfg, key, d, opts);
  } catch {
    return null;
  }
}

/** What covey read from one choice answer: the choice, how likely the host said it is, and whether that is enough. */
export interface ReadChoice {
  choice: string;
  /** The probability of the chosen answer, or `null` when the host gave none. */
  p: number | null;
  sure: boolean;
}

/**
 * The choice of a question and how sure the host is of it, or `null` when the
 * answer is not a choice.
 *
 * The probability is `probabilities[choice]` when the host sends it, else
 * `confidence`. Never `confidence` before `probabilities`: TypeSafe's
 * `confidence` is the margin between the two answers, so `do` at 0.60 against
 * `wake` at 0.40 comes with a confidence of 0.20. A chat adapter writes no
 * probabilities, and there `confidence` is how sure the model is of its answer.
 * A host that says nothing of either is taken at its word.
 */
export function readChoice(a: Answer | undefined, threshold: number): ReadChoice | null {
  if (!a || a.type !== "choice") return null;
  const fromTable = a.probabilities?.[a.choice];
  const p = typeof fromTable === "number" && Number.isFinite(fromTable) ? fromTable : a.confidence ?? null;
  return { choice: a.choice, p, sure: p === null || p >= threshold };
}

/** A probability as a note writes it: `p=0.60`. */
export const pText = (p: number | null): string => (p === null ? "no probability given" : `p=${p.toFixed(2)}`);

/** Ask, and keep the reason on failure: one line, a status and never a body. */
export async function askOrWhy(cfg: DecisionSettings, key: string, d: Decision, opts: AskOptions = {}): Promise<{ answers: Record<string, Answer> } | { why: string }> {
  try {
    return { answers: await askDecision(cfg, key, d, opts) };
  } catch (e: unknown) {
    const err = e as Error & { name?: string };
    if (err?.name === "TimeoutError" || err?.name === "AbortError") return { why: `the decision model gave no answer in ${Math.round((opts.timeoutMs ?? DECISION_TIMEOUT_MS) / 1000)} s` };
    const msg = String(err?.message ?? e).split("\n")[0] ?? "";
    return { why: msg.startsWith("the decision model") ? msg : `the decision model could not be reached: ${msg}` };
  }
}
