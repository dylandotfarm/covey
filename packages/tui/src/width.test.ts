import { test } from "node:test";
import assert from "node:assert/strict";
import stringWidth from "string-width";
import { clusterWidth, cutTo, expandTabs, graphemes, padTo, TAB_STOP, width } from "./width.js";
import { elide, truncate } from "./lines.js";

// The cases #24 measured, and the columns a terminal paints for each.
const E_ACUTE = "é"; // e and a combining acute: one é
const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}"; // four people, three ZWJ
const HEART = "❤️"; // a text heart made an emoji by VS16
const THUMB = "\u{1F44D}\u{1F3FD}"; // a thumb with a skin tone
const FLAG = "\u{1F1EC}\u{1F1E7}"; // two regional indicators

test("width() counts each case of #24 as the terminal paints it", () => {
  assert.equal(width(E_ACUTE), 1);
  assert.equal(width(FAMILY), 2);
  assert.equal(width(HEART), 2);
  assert.equal(width(THUMB), 2);
  assert.equal(width(FLAG), 2);
  assert.equal(width("中文"), 4);
  assert.equal(width("a​b"), 2, "a zero-width space paints nothing");
  assert.equal(width("à́"), 1, "two marks on one letter");
});

test("width() agrees with string-width, which ink lays a row out with", () => {
  // Two measures of one row are two answers, and the row overflows wherever
  // they disagree. Only the tab differs, on purpose (see `expandTabs`).
  const samples = [
    "plain ascii", "an em dash — and an ellipsis…", "│─┼ box", "⚠ warning", "⚡ ✅ ❌ ⭐",
    E_ACUTE, FAMILY, HEART, THUMB, FLAG, "日本語のテキスト", "한국어", "각",
    `mixed ${FAMILY} and ${E_ACUTE} and 中`, "ｶﾞ", "नि", "\u{1F600}\u{1F601}",
  ];
  for (const s of samples) assert.equal(width(s), stringWidth(s), JSON.stringify(s));
});

test("a tab still in a string counts as the most it can become", () => {
  assert.equal(width("\t"), TAB_STOP);
  assert.equal(clusterWidth("\t"), TAB_STOP);
});

test("expandTabs stops at every TAB_STOP columns from the start of the line", () => {
  assert.equal(expandTabs("\tif (x) {"), " ".repeat(TAB_STOP) + "if (x) {");
  assert.equal(expandTabs("ab\tc"), "ab" + " ".repeat(TAB_STOP - 2) + "c");
  assert.equal(expandTabs("\t", 1), " ".repeat(TAB_STOP - 1), "a span that starts at column 1");
  assert.equal(expandTabs("中\tx"), "中" + " ".repeat(TAB_STOP - 2) + "x", "the stop counts columns, not code points");
  assert.equal(expandTabs("ab\n\tc"), "ab\n" + " ".repeat(TAB_STOP) + "c", "a newline starts the count again");
  assert.equal(expandTabs("no tab"), "no tab");
});

test("graphemes() never splits what the reader sees as one character", () => {
  assert.deepEqual(graphemes(`a${E_ACUTE}${FAMILY}b`), ["a", E_ACUTE, FAMILY, "b"]);
  assert.deepEqual(graphemes(`${FLAG}${THUMB}`), [FLAG, THUMB]);
  assert.deepEqual(graphemes("abc"), ["a", "b", "c"]);
  assert.deepEqual(graphemes("\u{1F600}x"), ["\u{1F600}", "x"], "a surrogate pair is one");
});

test("cutTo() cuts between clusters and inside the budget", () => {
  assert.equal(cutTo(`ab${FAMILY}cd`, 3), "ab", "the family does not fit in one column, and is not cut");
  assert.equal(cutTo(`ab${FAMILY}cd`, 4), `ab${FAMILY}`);
  assert.equal(cutTo(`${E_ACUTE}${E_ACUTE}x`, 2), `${E_ACUTE}${E_ACUTE}`, "the accents stay with their letters");
  assert.equal(cutTo("abcdef", 3), "abc");
  assert.equal(cutTo("abc", 0), "");
});

test("padTo() pads by columns, not by code units", () => {
  assert.equal(width(padTo(FAMILY, 6)), 6);
  assert.equal(width(padTo(E_ACUTE, 4)), 4);
  assert.equal(padTo("wide text", 3), "wide text", "it never cuts");
});

test("truncate() and elide() fit the budget and cut no cluster", () => {
  const s = `${FAMILY}${E_ACUTE}${FLAG} the quick brown fox ${THUMB}${HEART} jumps`;
  for (let n = 1; n <= width(s); n++) {
    const t = truncate(s, n);
    assert.ok(width(t) <= n, `truncate to ${n} measured ${width(t)}`);
    const e = elide(s, n);
    assert.ok(width(e) <= n, `elide to ${n} measured ${width(e)}`);
    for (const g of graphemes(t.replace(/…$/, ""))) assert.ok(s.includes(g), `truncate cut a cluster at ${n}`);
  }
  assert.ok(!truncate("\tif (x) {", 40).includes("\t"), "a truncated string is painted as it is, so its tabs go");
});
