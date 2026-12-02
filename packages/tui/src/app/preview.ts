/**
 * The picture preview (#163, #165): open one, walk to the next, and its keys.
 */
import { type MediaRef, type Overlay } from "../store.js";
import { graphicsEnabled, mediaBox, kittyTransmit } from "../media.js";
import { OPEN_GESTURE } from "./shared.js";
import { truncate } from "../lines.js";
import { threadFileUri } from "../links.js";
import { loadPreview, nextImageId } from "../mediaView.js";
import type { AppCtx, AppKey } from "./model.js";

/**
 * Paint one of a thread's files over the transcript (#163).
 *
 * The bytes come from the daemon that holds the thread, over its own `/file`
 * route, so this works for a screenshot made on a machine anywhere — which is
 * the case the browser route exists for and a `file://` path cannot serve.
 *
 * The graphics escape is written out of band, to the stream ink owns. It
 * measures 17 columns to `string-width`, so it can never travel inside a
 * painted row; what goes in the rows is the placeholder rectangle, which
 * measures exactly the cells it covers. See `media.ts`.
 */
export function openMediaPreview(app: AppCtx, files: MediaRef[], at: number) {
  const { store } = app;
  // Asked here, and not read into a constant beside `HYPERLINKS`. A constant
  // is right for that one because every span of every paint consults it; this
  // is consulted once per click, so the saving is nothing and the cost is a
  // module that has to be loaded after the environment is set. That is the
  // same trap as `NODE_ENV` in the CLI entry: node evaluates every static
  // import before the first statement of a file.
  if (!graphicsEnabled()) {
    const name = files[at]?.name ?? "the file";
    store.notify(`this terminal cannot paint a picture — ${OPEN_GESTURE} to open ${truncate(name, 40)} in a browser`);
    return;
  }
  showMedia(app, files, at);
}

/**
 * Put one of `files` on the screen, and fetch it if covey does not hold it.
 *
 * The same call opens the preview and walks it, so an arrow key and a click
 * take exactly the same route. `files` is passed through rather than read
 * from the overlay, because the list is frozen when the preview opens: see
 * `Overlay` in `store.ts`.
 */
export function showMedia(app: AppCtx, files: MediaRef[], at: number) {
  const { cellSize, linkCtx, mainW, stdout, store, transcriptH } = app;
  const ref = files[at];
  if (!ref) return;
  const uri = threadFileUri(ref.threadId, ref.path, linkCtx);
  if (!uri) {
    store.notify(`covey has no address for the machine that holds ${truncate(ref.name, 40)}`);
    return;
  }
  store.setOverlay({ kind: "media", files, at, view: { kind: "loading" } });
  // The rectangle is worked out from the pane as it is now. A resize while a
  // preview is open leaves the picture at the size it was transmitted, and
  // `OverlayView` paints only the rows that still fit.
  const max = { cols: Math.max(1, mainW - 6), rows: Math.max(1, transcriptH - 4) };
  void loadPreview(uri, ref.name).then((got) => {
    // The reader may have closed this, or walked on, while covey fetched.
    // The store, not `state`: that is the snapshot from before. `at` and the
    // list together say it is still this picture that is wanted, so a slow
    // fetch can never paint over a later one.
    const ov = store.getState().overlay;
    if (ov?.kind !== "media" || ov.at !== at || ov.files !== files) return;
    if ("error" in got) return store.setOverlay({ ...ov, view: { kind: "error", message: got.error } });
    const box = mediaBox(got, cellSize.current, max);
    const id = nextImageId();
    stdout.write(kittyTransmit(id, got.png, box.cols, box.rows));
    store.setOverlay({ ...ov, view: { kind: "ready", id, cols: box.cols, rows: box.rows, poster: got.poster } });
  });
}

/**
 * The arrow keys walk the pictures of the open conversation (#165).
 *
 * They stop at each end rather than wrap, as the usage overlay's windows do,
 * and the count beside the name is what says there is no more to see. `h`
 * and `l` come along because the rest of covey's overlays take them.
 */
export function handleMediaKey(app: AppCtx, ov: Overlay & { kind: "media" }, input: string, key: AppKey) {
  const step = key.leftArrow || key.upArrow || input === "h" || input === "k" ? -1
    : key.rightArrow || key.downArrow || input === "l" || input === "j" ? 1
    : 0;
  if (step === 0) return;
  const at = ov.at + step;
  if (at < 0 || at >= ov.files.length) return;
  showMedia(app, ov.files, at);
}
