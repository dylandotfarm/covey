/**
 * Text selection in the composer (#3), driven through the real component.
 *
 * `composerSelection.test.ts` states what the rows and the copy are. This
 * states that a press, a drag and a release on the draft reach them: the
 * geometry comes from the composer's place on the screen, and the copy from
 * the draft App holds, so neither can be checked anywhere else.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.COVEY_CONFIG = mkdtempSync(join(tmpdir(), "covey-tui-composer-select-"));
// Colour on, so the frame carries the selection's background. Ink's colour
// library reads this once, as it loads, so everything that loads Ink is
// imported after this line and not above it.
process.env.FORCE_COLOR = "3";
const React = (await import("react")).default;
const { render } = await import("ink");
const { App } = await import("./components/App.js");
const { Store, selectionBounds } = await import("./store.js");
const { FakeStdin, FakeStdout, settle, until } = await import("./components/testTerminal.js");

const ESC = "\u001b";
const DRAFT = "please rename packages/tui/src/lines.ts to text.ts";

const press = (col: number, row: number) => `${ESC}[<0;${col};${row}M`;
const drag = (col: number, row: number) => `${ESC}[<32;${col};${row}M`;
const release = (col: number, row: number) => `${ESC}[<0;${col};${row}m`;

/** Mount App at 120x30 with one thread open and `draft` in its composer. */
async function mountComposer(draft: string) {
  const store = new Store([]);
  store.state = {
    ...store.state,
    focus: "composer",
    selected: { machine: "m", threadId: "t" },
    view: {
      machine: "m", threadId: "t", thread: null, items: new Map(), loading: false, error: null,
      hasMore: false, loadingOlder: false, seq: 1, commands: null, dirs: new Map(),
    },
  } as unknown as InstanceType<typeof Store>["state"];
  store.state.drafts.set("t", draft);
  const stdout = new FakeStdout();
  stdout.columns = 120;
  stdout.rows = 30;
  const stdin = new FakeStdin();
  const ink = render(React.createElement(App, { store }), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true, exitOnCtrlC: false, patchConsole: false,
  });
  await until(() => stdout.lastFrame.includes(draft.slice(0, 20)));
  await settle(60);
  return { store, stdin, stdout, unmount: () => ink.unmount() };
}

/** What the last OSC 52 put on the clipboard. */
function clipboard(frames: string[]): string | null {
  const re = new RegExp(ESC + "\\]52;c;([A-Za-z0-9+/=]*)\\u0007");
  for (const chunk of frames.slice().reverse()) {
    const m = re.exec(chunk);
    if (m) return Buffer.from(m[1]!, "base64").toString("utf8");
  }
  return null;
}

// Thirty rows: the title, the divider, 24 rows of transcript, then the
// composer's top border on row 27 and the draft on row 28. The sidebar is 34
// columns, and the composer's border and padding put the draft's first
// character on column 37.
const ROW = 28;
const COL0 = 37;

test("a drag over the draft selects that text and copies it", async () => {
  const { store, stdin, stdout, unmount } = await mountComposer(DRAFT);
  try {
    const from = DRAFT.indexOf("packages");
    const to = from + "packages/tui/src/lines.ts".length;
    stdin.type(press(COL0 + from, ROW) + drag(COL0 + to - 3, ROW) + drag(COL0 + to, ROW) + release(COL0 + to, ROW));
    await until(() => clipboard(stdout.frames) !== null);
    assert.equal(clipboard(stdout.frames), "packages/tui/src/lines.ts");
    const sel = store.getState().selection;
    assert.equal(sel?.pane, "composer");
    assert.equal(sel?.dragging, false);
    assert.equal(store.getState().drafts.get("t"), DRAFT, "a selection does not change the draft");
  } finally { unmount(); }
});

test("a double click on the draft takes the whole path", async () => {
  const { store, stdin, stdout, unmount } = await mountComposer(DRAFT);
  try {
    const at = COL0 + DRAFT.indexOf("tui");
    stdin.type((press(at, ROW) + release(at, ROW)).repeat(2));
    await until(() => clipboard(stdout.frames) !== null);
    assert.equal(clipboard(stdout.frames), "packages/tui/src/lines.ts");
    const { from, to } = selectionBounds(store.getState().selection!);
    assert.deepEqual([from.col, to.col], [DRAFT.indexOf("packages"), DRAFT.indexOf(" to ")]);
  } finally { unmount(); }
});

test("the selection is painted in the composer, and a key clears it", async () => {
  const { store, stdin, stdout, unmount } = await mountComposer(DRAFT);
  try {
    const at = COL0 + DRAFT.indexOf("rename");
    stdin.type((press(at, ROW) + release(at, ROW)).repeat(2));
    await until(() => store.getState().selection !== null);
    await settle(80);
    // The selection colours: a 24-bit background behind the word.
    assert.match(stdout.lastFrame, /\u001b\[48;2;[0-9;]+m(\u001b\[38;2;[0-9;]+m)?rename\u001b/);
    assert.doesNotMatch(stdout.lastFrame, /\u001b\[48;2;[0-9;]+m(\u001b\[38;2;[0-9;]+m)?please/, "only the word is painted");
    stdin.type("x");
    await until(() => store.getState().selection === null);
    assert.equal(store.getState().selection, null);
  } finally { unmount(); }
});

test("a single click on the draft selects nothing", async () => {
  const { store, stdin, stdout, unmount } = await mountComposer(DRAFT);
  try {
    const at = COL0 + 3;
    stdin.type(press(at, ROW) + release(at, ROW));
    await settle(150);
    assert.equal(store.getState().selection, null);
    assert.equal(clipboard(stdout.frames), null);
  } finally { unmount(); }
});
