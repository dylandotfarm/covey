import { test } from "node:test";
import assert from "node:assert/strict";
import { readReferences } from "./referenceConfig.js";

const ok = { prefix: "ABC-", then: "digits", url: "https://acme.example/browse/ABC-{n}" };

test("a good form is read as written, and none is an empty list", () => {
  assert.deepEqual(readReferences(undefined), []);
  assert.deepEqual(readReferences([ok]), [ok]);
});

test("a wrong field is refused by name", () => {
  const bad = (f: unknown, text: RegExp) => { const r = readReferences([f]); assert.ok("error" in r && text.test(r.error), JSON.stringify(r)); };
  bad({ ...ok, prefix: "" }, /prefix/);
  bad({ ...ok, prefix: "1A" }, /starts with a letter/);
  bad({ ...ok, prefix: "A B" }, /starts with a letter/);
  bad({ ...ok, then: "letters" }, /"then"/);
  bad({ ...ok, url: "https://x/no-slot" }, /\{n\}/);
  bad({ ...ok, url: "javascript:{n}" }, /http/);
  bad({ ...ok, extra: 1 }, /not a field/);
  bad("ABC-", /one object/);
  const twice = readReferences([ok, ok]);
  assert.ok("error" in twice && /twice/.test(twice.error));
});

test("a manifest carries its reference forms, and a wrong one makes the manifest invalid", async () => {
  const { readManifest } = await import("./extensions.js");
  const files = (refs: unknown) => new Map([["covey-extension.json", Buffer.from(JSON.stringify({ name: "acme", references: refs }))]]);
  const good = readManifest("acme", files([ok]));
  assert.ok(!("error" in good) && good.references.length === 1);
  const bad = readManifest("acme", files([{ ...ok, then: "words" }]));
  assert.ok("error" in bad && /"then"/.test(bad.error));
});
