import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionSummary, ReferenceForm } from "@covey/protocol";
import { findReferences, referenceForms } from "./references.js";

const ABC: ReferenceForm = { prefix: "ABC-", then: "digits", url: "https://acme.example/browse/ABC-{n}" };

test("a prefix and digits make a reference with the address built from them", () => {
  const [h] = findReferences("see ABC-123, then stop", [ABC]);
  assert.deepEqual(h, { start: 4, end: 11, text: "ABC-123", url: "https://acme.example/browse/ABC-123" });
});

test("a token that is the tail or the head of a longer word is text", () => {
  for (const t of ["XABC-1", "/browse/ABC-1", "ABC-1x", "ABC-1.json", "ABC-1.5", "ABC-1-2", "ABC-", "ABC-x", "ABC-1234567890"]) {
    assert.deepEqual(findReferences(t, [ABC]), [], t);
  }
});

test("a line a cutter ended links nothing (#276)", () => {
  assert.deepEqual(findReferences("see ABC-12…", [ABC]), []);
  assert.deepEqual(findReferences("see ABC-12...", [ABC]), []);
});

test("brackets, quotes and the end of a sentence do not hold a token", () => {
  const hits = findReferences("(ABC-1) \"ABC-2\" ABC-3.", [ABC]);
  assert.deepEqual(hits.map((h) => h.text), ["ABC-1", "ABC-2", "ABC-3"]);
});

test("two forms never overlap and each hit is in order", () => {
  const AB: ReferenceForm = { prefix: "AB", then: "digits", url: "https://x/{n}" };
  const hits = findReferences("ABC-1 and AB2", [AB, ABC]);
  assert.deepEqual(hits.map((h) => h.text), ["ABC-1", "AB2"]);
});

test("the digits go into the address and nothing else does", () => {
  const f: ReferenceForm = { prefix: "T", then: "digits", url: "https://x/{n}/{n}" };
  assert.equal(findReferences("T42", [f])[0]!.url, "https://x/42/42");
});

test("only approved extensions that reach the project give forms", () => {
  const ext = (state: ExtensionSummary["state"], scope: ExtensionSummary["scope"]) => ({ name: "e", scope, rev: 1, hash: "h", state, references: [ABC] }) as ExtensionSummary;
  const ctx = { fleet: "covey", pool: "github.com/a/b" };
  assert.equal(referenceForms([ext("approved", { kind: "covey" })], ctx).length, 1);
  assert.equal(referenceForms([ext("suspended", { kind: "covey" })], ctx).length, 0);
  assert.equal(referenceForms([ext("approved", { kind: "project", pool: "github.com/x/y" })], ctx).length, 0);
  assert.equal(referenceForms([ext("approved", { kind: "project", pool: "github.com/a/b" })], ctx).length, 1);
  assert.equal(referenceForms([ext("approved", { kind: "fleet", fleet: "work" })], ctx).length, 0);
});
