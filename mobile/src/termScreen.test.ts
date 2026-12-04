import { test } from "node:test";
import assert from "node:assert/strict";
import { PhoneScreen, paletteColor } from "./termScreen";

const written = (s: PhoneScreen, data: string) => new Promise<void>((done) => s.write(data, done));

test("a program's screen comes back as rows of styled runs", async () => {
  const s = new PhoneScreen(20, 4);
  await written(s, "\x1b[2J\x1b[H\x1b[1;31mred\x1b[0m plain\r\n\x1b[2;3Hmoved");
  const rows = s.paint();
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0]![0], { text: "red", color: "#cd3131", bold: true });
  assert.equal(rows[0]!.map((r) => r.text).join(""), "red plain");
  assert.equal(s.text()[1], "  moved", "a cursor move lands where the program put it");
  // The cursor stands after `moved` as one inverted cell.
  assert.deepEqual(rows[1]!.at(-1), { text: " ", inverse: true });
});

test("the paste markers follow the mode the program asked for", async () => {
  const s = new PhoneScreen(20, 4);
  assert.equal(s.bracketed, false);
  await written(s, "\x1b[?2004h");
  assert.equal(s.bracketed, true);
});

test("the 256 colours", () => {
  assert.equal(paletteColor(1), "#cd3131");
  assert.equal(paletteColor(196), "#ff0000");
  assert.equal(paletteColor(232), "#080808");
  assert.equal(paletteColor(256), undefined);
});
