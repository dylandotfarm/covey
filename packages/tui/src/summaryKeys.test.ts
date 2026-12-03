/**
 * The project summary's key row (#221): every form names `e`, the forms run
 * longest first, and the pane paints the longest that fits whole — never a
 * form cut at the edge.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { projectKeyForms } from "./summaryKeys.js";
import { fitHint } from "./titleBar.js";
import { width } from "./lines.js";
import { SIDEBAR_W } from "./app/shared.js";

const KINDS = [
  { local: false, archived: false },
  { local: true, archived: false },
  { local: false, archived: true },
  { local: true, archived: true },
];

/** The keys a form names: each word before a description, or alone. */
function keysOf(form: string): string[] {
  return form.split(" · ").map((part) => part.split(" ")[0]!);
}

test("every form of every row names e", () => {
  for (const k of KINDS) {
    for (const form of projectKeyForms(k)) assert.ok(keysOf(form).includes("e"), `${JSON.stringify(k)}: ${form}`);
  }
});

test("the forms of one row name the same keys, longest first", () => {
  for (const k of KINDS) {
    const forms = projectKeyForms(k);
    const keys = keysOf(forms[0]!);
    for (let i = 1; i < forms.length; i++) {
      assert.deepEqual(keysOf(forms[i]!), keys, forms[i]);
      assert.ok(width(forms[i]!) < width(forms[i - 1]!), forms[i]);
    }
  }
});

test("b is offered on a repository project only, and g on a local project only", () => {
  for (const form of projectKeyForms({ local: false, archived: false })) {
    assert.ok(keysOf(form).includes("b"));
    assert.ok(!keysOf(form).includes("g"));
  }
  for (const form of projectKeyForms({ local: true, archived: false })) {
    assert.ok(keysOf(form).includes("g"));
    assert.ok(!keysOf(form).includes("b"));
  }
});

test("a 100- and a 120-column terminal get a form with words, not the keys alone", () => {
  for (const cols of [100, 120]) {
    // The pane beside the sidebar, less the summary's padding.
    const room = cols - SIDEBAR_W - 4;
    for (const k of KINDS) {
      const forms = projectKeyForms(k);
      const got = fitHint(forms, room);
      assert.ok(got && got !== forms.at(-1), `${cols} ${JSON.stringify(k)}: ${got}`);
      assert.ok(width(got) <= room);
    }
  }
});

test("the row is never wider than the room, and is empty below the shortest form", () => {
  for (const k of KINDS) {
    const forms = projectKeyForms(k);
    for (let room = 0; room <= 140; room++) {
      const got = fitHint(forms, room);
      assert.ok(width(got) <= room, `${room}: ${got}`);
      // The longest that fits: no longer form would have fitted.
      const at = got ? forms.indexOf(got) : forms.length;
      for (let i = 0; i < at; i++) assert.ok(width(forms[i]!) > room);
    }
    assert.equal(fitHint(forms, width(forms.at(-1)!) - 1), "");
  }
});
