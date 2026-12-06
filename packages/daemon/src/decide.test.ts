import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DECISION_PROVIDERS, type DecisionSettings } from "@covey/protocol";
import { MAX_QUESTIONS, ask, askDecision, decisionReady, decisionRequestError, endpointOf, readAnswer, readAnswers, readChoice, type Decision, type Question } from "./decide.js";

const QUESTION: Question = { type: "choice", instructions: "merge?", criteria: { do: "yes", wake: "no" } };
const D: Decision = { state: { base: "main" }, questions: { action: QUESTION } };
const cfg = (provider: DecisionSettings["provider"], baseUrl: string): DecisionSettings => ({ provider, baseUrl, model: "m-1", secret: "KEY", behind: true });

interface Seen { url: string; headers: IncomingMessage["headers"]; body: { model?: string; input?: Record<string, unknown>; messages?: { content: string }[] } & Record<string, unknown> }

/** A real HTTP server that answers like a host of each provider, and keeps what it was sent. */
async function host(answer: (seen: Seen) => { status?: number; json: unknown }) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const s: Seen = { url: req.url ?? "", headers: req.headers, body: JSON.parse(raw || "{}") };
      seen.push(s);
      const a = answer(s);
      res.writeHead(a.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(a.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
}

const JEV = { model: "typesafe/jev", answers: { action: { type: "choice", choice: "do", confidence: 0.97, probabilities: { do: 0.97, wake: 0.03 } } }, usage: { input_tokens: 5, output_tokens: 1 } };

test("every provider has a path, and Cloudflare's base holds the account", () => {
  assert.equal(endpointOf(cfg("typesafe", "https://t.test")), "https://t.test/v1/systemone");
  assert.equal(endpointOf(cfg("aimlapi", "https://a.test/")), "https://a.test/v1/decisions");
  assert.equal(endpointOf(cfg("aimlapi", "https://a.test/v1")), "https://a.test/v1/decisions");
  assert.equal(endpointOf(cfg("openrouter", "https://o.test")), "https://o.test/api/alpha/decisions");
  assert.equal(endpointOf(cfg("cloudflare", "https://c.test/client/v4/accounts/9")), "https://c.test/client/v4/accounts/9/ai/run");
  assert.equal(endpointOf(cfg("openai", "https://x.test")), "https://x.test/v1/chat/completions");
  assert.equal(endpointOf(cfg("anthropic", "https://x.test")), "https://x.test/v1/messages");
  assert.equal(DECISION_PROVIDERS.length, 6);
});

test("TypeSafe's own API, the AI/ML API and OpenRouter share one shape: model, state and questions at the top, a bearer key", async (t) => {
  for (const [provider, path] of [["typesafe", "/v1/systemone"], ["aimlapi", "/v1/decisions"], ["openrouter", "/api/alpha/decisions"]] as const) {
    const h = await host(() => ({ json: JEV }));
    t.after(h.close);
    const a = await askDecision(cfg(provider, h.base), "sk-secret", D);
    assert.deepEqual(a.action, { type: "choice", choice: "do", confidence: 0.97, probabilities: { do: 0.97, wake: 0.03 } });
    assert.equal(h.seen[0]!.url, path);
    assert.equal(h.seen[0]!.headers.authorization, "Bearer sk-secret");
    assert.deepEqual(Object.keys(h.seen[0]!.body).sort(), ["model", "questions", "state"]);
    assert.equal(h.seen[0]!.body.model, "m-1");
  }
});

test("the Cloudflare shape wraps the body in input and reads the answer from result", async (t) => {
  const h = await host(() => ({ json: { success: true, result: { answers: JEV.answers } } }));
  t.after(h.close);
  const a = await askDecision(cfg("cloudflare", `${h.base}/client/v4/accounts/9`), "k", D);
  assert.equal((a.action as { choice?: string }).choice, "do");
  assert.equal(h.seen[0]!.url, "/client/v4/accounts/9/ai/run");
  assert.deepEqual(Object.keys(h.seen[0]!.body.input!).sort(), ["questions", "state"]);
});

test("a chat model is asked the same questions and its constrained answer is read", async (t) => {
  const reply = '```json\n{"answers":{"action":{"type":"choice","choice":"wake","confidence":0.9}}}\n```';
  const o = await host(() => ({ json: { choices: [{ message: { content: reply } }] } }));
  const an = await host(() => ({ json: { content: [{ type: "text", text: reply }] } }));
  t.after(o.close); t.after(an.close);
  assert.equal((await askDecision(cfg("openai", o.base), "k", D)).action!.type, "choice");
  assert.equal(o.seen[0]!.headers.authorization, "Bearer k");
  assert.deepEqual(JSON.parse(o.seen[0]!.body.messages![1]!.content).questions.action.criteria, { do: "yes", wake: "no" });
  await askDecision(cfg("anthropic", an.base), "k", D);
  assert.equal(an.seen[0]!.headers["x-api-key"], "k");
  assert.equal(an.seen[0]!.headers.authorization, undefined);
});

test("every failure is null, so the caller sends the turn", async (t) => {
  const bad = await host(() => ({ status: 500, json: {} }));
  const empty = await host(() => ({ json: { answers: {} } }));
  const stranger = await host(() => ({ json: { answers: { action: { type: "choice", choice: "merge-the-pr" } } } }));
  t.after(bad.close); t.after(empty.close); t.after(stranger.close);
  assert.equal(await ask(cfg("aimlapi", bad.base), "k", D), null, "a status");
  assert.equal(await ask(cfg("aimlapi", empty.base), "k", D), null, "no answer for the question");
  assert.equal(await ask(cfg("aimlapi", stranger.base), "k", D), null, "a choice that is not an option");
  assert.equal(await ask(cfg("aimlapi", "http://127.0.0.1:1"), "k", D), null, "nobody home");
  await assert.rejects(askDecision(cfg("aimlapi", bad.base), "k", D), /500/);
});

test("the key is never in an error", async (t) => {
  const bad = await host(() => ({ status: 401, json: { error: "bad key sk-secret-123" } }));
  t.after(bad.close);
  await assert.rejects(askDecision(cfg("aimlapi", bad.base), "sk-secret-123", D), (e: Error) => !e.message.includes("sk-secret-123"));
});

test("an answer is read only against its question", () => {
  assert.equal(readAnswers(D.questions, { action: { type: "choice", choice: "do" } })!.action!.type, "choice");
  assert.equal(readAnswers(D.questions, null), null);
  assert.equal(readAnswers({ q: { type: "noul", instructions: "x" } }, { q: { noul: 1.5 } }), null);
  assert.deepEqual(readAnswers({ q: { type: "noul", instructions: "x" } }, { q: { noul: 0.2 } }), { q: { type: "noul", noul: 0.2 } });
});

test("covey judges the probability of the chosen answer, not the margin", () => {
  // What jev-latest answered for PR #304: do at 0.60, and a confidence that is the margin.
  const jev = { type: "choice" as const, choice: "do", confidence: 0.2, probabilities: { do: 0.6, wake: 0.4 } };
  assert.deepEqual(readChoice(jev, 0.7), { choice: "do", p: 0.6, sure: false });
  assert.deepEqual(readChoice(jev, 0.55), { choice: "do", p: 0.6, sure: true }, "the threshold is the reader's");
  // With the richer state: do at 0.74, margin 0.48. The margin would refuse it.
  assert.equal(readChoice({ type: "choice", choice: "do", confidence: 0.48, probabilities: { do: 0.74, wake: 0.26 } }, 0.7)!.sure, true);
  assert.deepEqual(readChoice({ type: "choice", choice: "do", confidence: 0.99 }, 0.7), { choice: "do", p: 0.99, sure: true }, "a chat adapter gives confidence alone");
  assert.equal(readChoice({ type: "choice", choice: "do", confidence: 0.4 }, 0.7)!.sure, false);
  assert.deepEqual(readChoice({ type: "choice", choice: "do" }, 0.7), { choice: "do", p: null, sure: true }, "a host that says nothing is taken at its word");
  assert.equal(readChoice(undefined, 0.7), null);
});

test("a record with an empty field is not ready", () => {
  assert.equal(decisionReady(cfg("aimlapi", "http://x")), true);
  assert.equal(decisionReady({ ...cfg("aimlapi", "http://x"), model: "" }), false);
  assert.equal(decisionReady(null), false);
});

test("a score is read on its ordered list, and a noul near either end is sure", () => {
  const q = { type: "score" as const, instructions: "how big?", criteria: ["tiny", "medium", "huge"] };
  assert.deepEqual(readAnswer(q, { type: "score", score: 0.14, confidence: 0.72, probabilities: { 0: 0.86, 1: 0.14 } }, 0.7), { type: "score", score: 0.14, level: "tiny", p: 0.86, sure: true, probabilities: { 0: 0.86, 1: 0.14 } });
  assert.deepEqual(readAnswer(q, { type: "score", score: 1, confidence: 0.4 }, 0.7), { type: "score", score: 1, level: "huge", p: 0.4, sure: false }, "with no table, the nearest level and the confidence");
  const n = { type: "noul" as const, instructions: "risky?" };
  assert.deepEqual(readAnswer(n, { type: "noul", noul: 0.5 }, 0.7), { type: "noul", noul: 0.5, p: 0.5, sure: false });
  assert.equal(readAnswers({ s: q }, { s: { type: "score", score: 2 } }), null, "a score out of 0 to 1 is a wrong answer");
});

test("a request is checked before it goes, and each fault is named", () => {
  assert.equal(decisionRequestError({}, { a: QUESTION }), null);
  assert.match(decisionRequestError({}, {})!, /no question/);
  assert.match(decisionRequestError({}, { "1x": QUESTION })!, /must start with a letter/);
  assert.match(decisionRequestError({}, { a: { type: "choice", instructions: "x", criteria: { only: "one" } } })!, /two answers or more/);
  assert.match(decisionRequestError({}, { a: { type: "choice", instructions: "", criteria: { a: "1", b: "2" } } })!, /needs "instructions"/);
  assert.match(decisionRequestError({ big: "x".repeat(70_000) }, { a: QUESTION })!, /bytes, and the most is/);
});

test("a chat model is told the score type", async (t) => {
  const h = await host(() => ({ json: { choices: [{ message: { content: '{"answers":{"s":{"type":"score","score":0.9,"confidence":0.8}}}' } }] } }));
  t.after(h.close);
  const out = await askDecision(cfg("openai", h.base), "k", { state: {}, questions: { s: { type: "score", instructions: "how big?", criteria: ["small", "big"] } } });
  assert.deepEqual(out, { s: { type: "score", score: 0.9, confidence: 0.8 } });
  assert.match(String(h.seen[0]!.body.messages![0]!.content), /"score"/);
});

test("a chat model gets room to answer every question a request may hold", async (t) => {
  const h = await host(() => ({ json: { choices: [{ message: { content: "{}" } }] } }));
  t.after(h.close);
  const questions = Object.fromEntries(Array.from({ length: MAX_QUESTIONS }, (_, i) => [`q${i}`, QUESTION]));
  await askDecision(cfg("openai", h.base), "k", { state: {}, questions }).catch(() => {});
  await askDecision(cfg("anthropic", h.base), "k", { state: {}, questions }).catch(() => {});
  for (const s of h.seen) assert.ok(Number(s.body.max_tokens) >= 25 * MAX_QUESTIONS + 100, `max_tokens ${String(s.body.max_tokens)} holds ${MAX_QUESTIONS} answers`);
});

test("a probability out of 0 to 1 is not read", () => {
  assert.deepEqual(readChoice({ type: "choice", choice: "do", probabilities: { do: 7 } }, 0.7), { choice: "do", p: null, sure: true });
  assert.equal((readAnswers({ a: QUESTION }, { a: { type: "choice", choice: "do", confidence: 3 } })!.a as { confidence?: number }).confidence, undefined);
});
