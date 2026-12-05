import { test } from "node:test";
import assert from "node:assert/strict";
import type { DecisionSettings } from "@covey/protocol";
import { askModel, decide, decisionReady, endpointOf, parseVerdict } from "./decide.js";

const cfg = (over: Partial<DecisionSettings> = {}): DecisionSettings => ({ provider: "openai", baseUrl: "https://api.example.com", model: "small-1", secret: "KEY", behind: true, ...over });

function fake(body: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;
  return { f, calls };
}

test("the endpoint follows the API shape and tolerates a /v1 on the base", () => {
  assert.equal(endpointOf(cfg()), "https://api.example.com/v1/chat/completions");
  assert.equal(endpointOf(cfg({ baseUrl: "https://api.example.com/v1/" })), "https://api.example.com/v1/chat/completions");
  assert.equal(endpointOf(cfg({ provider: "anthropic" })), "https://api.example.com/v1/messages");
});

test("the OpenAI shape sends a bearer key and reads the first choice", async () => {
  const { f, calls } = fake({ choices: [{ message: { content: '{"action":"do","why":"ok"}' } }] });
  const v = await decide(cfg(), "sk-1", "sys", { a: 1 }, { fetch: f });
  assert.deepEqual(v, { action: "do", why: "ok" });
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer sk-1");
  assert.equal(JSON.parse(String(calls[0]!.init.body)).messages[0].role, "system");
});

test("the Anthropic shape sends x-api-key and reads the text blocks", async () => {
  const { f, calls } = fake({ content: [{ type: "text", text: 'Sure: {"action":"wake","why":"big"}' }] });
  const v = await decide(cfg({ provider: "anthropic" }), "k", "sys", {}, { fetch: f });
  assert.deepEqual(v, { action: "wake", why: "big" });
  const h = calls[0]!.init.headers as Record<string, string>;
  assert.equal(h["x-api-key"], "k");
  assert.equal(h.authorization, undefined);
  assert.equal(JSON.parse(String(calls[0]!.init.body)).system, "sys");
});

test("every failure is null, so the caller sends the turn", async () => {
  assert.equal(await decide(cfg(), "k", "s", {}, { fetch: fake({}, 500).f }), null, "a status");
  assert.equal(await decide(cfg(), "k", "s", {}, { fetch: fake({ choices: [] }).f }), null, "no text");
  assert.equal(await decide(cfg(), "k", "s", {}, { fetch: fake({ choices: [{ message: { content: "merge it" } }] }).f }), null, "no verdict");
  const boom = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
  assert.equal(await decide(cfg(), "k", "s", {}, { fetch: boom }), null, "a network error");
  await assert.rejects(askModel(cfg(), "k", "s", "u", { fetch: fake({}, 401).f }), /401/);
});

test("a verdict is one of two words", () => {
  assert.equal(parseVerdict('{"action":"merge"}'), null);
  assert.equal(parseVerdict("{broken"), null);
  assert.deepEqual(parseVerdict('```json\n{"action":"do"}\n```'), { action: "do", why: "" });
});

test("a record with an empty field is not ready", () => {
  assert.equal(decisionReady(cfg()), true);
  assert.equal(decisionReady(cfg({ model: "" })), false);
  assert.equal(decisionReady(null), false);
});
