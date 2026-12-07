/**
 * A resize repaints the whole screen from the top-left cell (#340).
 *
 * Ink's incremental renderer writes a frame relative to the cursor. It goes up
 * `lines - 1` rows from where the last frame ended and rewrites only the lines
 * that differ from its record of that frame. That is correct only while the
 * screen holds what the record says, and a resize is where the terminal can
 * change the screen under it:
 *
 * - macOS Terminal reflows its lines when the width changes, also on the
 *   alternate screen, so a full-width row becomes two rows and every row
 *   under it moves down.
 * - A terminal that gets taller can pull rows down from above, and one that
 *   gets shorter can push rows off the top, so the cursor is no longer on the
 *   row the record expects.
 *
 * Ink clears only when the width gets smaller, and then with `eraseLines`,
 * which is also relative to the cursor. So the next frame starts on the wrong
 * row, and the lines the diff calls unchanged keep what the terminal moved
 * there. The reader sees the top rows two times, or no top rows.
 *
 * The fix does not depend on what the terminal did. On each resize, before
 * Ink's own handler runs, covey homes the cursor with an absolute move, clears
 * the screen, and empties Ink's record. Ink then writes its next frame whole,
 * from row one. The cost is one full frame per resize, which #78 permits:
 * #78 keeps a *keystroke* small, and a resize is not a keystroke.
 *
 * Ink has no public call that empties its record, so this module reads the
 * instance from Ink's own `instances` map. `repaint.test.ts` holds the fields
 * this module writes, so an Ink upgrade that renames one fails a test and not
 * a reader's screen.
 */

/** The fields of Ink's instance that hold its record of the screen. */
export interface InkRecord {
  lastOutput: string;
  lastOutputToRender: string;
  lastOutputHeight: number;
  log: { reset(): void };
}

/** A stdout: it says when it was resized, and it takes a write. */
export interface ResizingStream {
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
  write(data: string): unknown;
}

/** Ink's map from a stdout to the one instance that paints it. */
export type InkInstances = WeakMap<object, unknown>;

/**
 * Home the cursor, then clear the screen. Both moves are absolute.
 *
 * No `CSI 3 J`: on the alternate screen there is no scrollback of covey's to
 * clear, and macOS Terminal would clear the reader's shell scrollback instead.
 */
export const HOME_AND_CLEAR = "\u001b[H\u001b[2J";

/**
 * Load Ink's `instances` map, which the package does not export.
 *
 * When a later Ink moves the file, this gives an empty map, and the handler
 * then does nothing. A resize must not cost the reader a client that starts.
 * `repaint.test.ts` fails in that case, so the move is found before a release.
 */
export async function loadInkInstances(): Promise<InkInstances> {
  try {
    // A file URL is not subject to the package's `exports`, and it is the same
    // module that Ink itself imports, so this is the same map.
    const url = new URL("./instances.js", import.meta.resolve("ink"));
    const mod = (await import(url.href)) as { default?: unknown };
    if (mod.default instanceof WeakMap) return mod.default;
  } catch {
    // Fall through to the empty map.
  }
  return new WeakMap();
}

/** True when `ink` has every field `forget` writes. */
export function isInkRecord(ink: unknown): ink is InkRecord {
  if (typeof ink !== "object" || ink === null) return false;
  const r = ink as Partial<InkRecord>;
  return typeof r.lastOutput === "string"
    && typeof r.lastOutputToRender === "string"
    && typeof r.lastOutputHeight === "number"
    && typeof r.log?.reset === "function";
}

/** Make Ink write its next frame whole, as it does after `suspendTerminal`. */
export function forget(ink: InkRecord) {
  ink.lastOutput = "";
  ink.lastOutputToRender = "";
  ink.lastOutputHeight = 0;
  ink.log.reset();
}

/**
 * Clear the screen and empty Ink's record on each resize of `stdout`.
 *
 * Call this **before** `render()`. Node calls the listeners of an event in the
 * order they were added, and this one must run before the handler Ink adds
 * inside `render()`, because that handler paints. Returns the call that
 * removes the listener.
 */
export function repaintWholeOnResize(stdout: ResizingStream, instances: InkInstances): () => void {
  const on = () => {
    const ink = instances.get(stdout);
    if (!isInkRecord(ink)) return;
    stdout.write(HOME_AND_CLEAR);
    forget(ink);
  };
  stdout.on("resize", on);
  return () => { stdout.off("resize", on); };
}
