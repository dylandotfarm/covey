import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAnswer, int, list, lit, nullable, opt, shape, str } from "./schema.js";

interface Row { n: number; name: string; tag: "a" | "b"; note?: string; kids: { id: string }[]; at: string | null }
const row = shape<Row>({ n: int, name: str, tag: lit("a", "b"), note: opt(str), kids: list(shape<{ id: string }>({ id: str })), at: nullable(str) });

test("a right answer is cut down to the schema, and what the command printed beyond it is dropped", () => {
  const r = checkAnswer(row, JSON.stringify({ n: 1, name: "x", tag: "a", kids: [{ id: "k", extra: 1 }], at: null, secret: "leak" }));
  assert.deepEqual(r, { ok: true, value: { n: 1, name: "x", tag: "a", kids: [{ id: "k" }], at: null } });
});

test("a wrong answer names the field that is wrong", () => {
  const bad = (v: unknown) => { const r = checkAnswer(row, JSON.stringify(v)); return r.ok ? "ok" : r.error; };
  assert.match(bad({ n: 1, name: "x", tag: "a", kids: [{ id: 3 }], at: null }), /^answer\.kids\[0\]\.id: expected a string, got the number 3/);
  assert.match(bad({ n: 1.5, name: "x", tag: "a", kids: [], at: null }), /answer\.n: expected a whole number/);
  assert.match(bad({ n: 1, name: "x", tag: "c", kids: [], at: null }), /answer\.tag: expected one of "a", "b"/);
});

test("a missing field is refused and never a default: the watch must not read empty facts", () => {
  const r = checkAnswer(row, JSON.stringify({ n: 1, name: "x", tag: "a", kids: [] }));
  assert.deepEqual(r, { ok: false, error: "answer.at: the field is missing" });
});

test("text that is not JSON says so, and what it started with", () => {
  const r = checkAnswer(row, "Error: not logged in");
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.error, /not JSON.*Error: not logged in/);
  assert.match((checkAnswer(row, "") as { error: string }).error, /it is empty/);
});
