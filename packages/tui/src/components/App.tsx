import { useEffect } from "react";
import { useInput } from "ink";
import type { Store } from "../store.js";
import { useAppModel } from "../app/model.js";
import { onInput } from "../app/keys.js";
import { dragScrollStep, stopDragScroll } from "../app/pointer.js";
import { renderApp } from "../app/view.js";

export { SIDEBAR_W } from "../app/shared.js";
export { DRAG_SCROLL_MS } from "../app/pointer.js";
export { PASTE_SEAM_MS } from "../app/paste.js";

/**
 * The client's one screen.
 *
 * `useAppModel` holds the state and the layout, and every handler under
 * `src/app` takes that model as its first argument. A handler reads the model
 * of the render that made it, as it did when it was a closure here.
 */
export function App({ store }: { store: Store }) {
  const app = useAppModel(store);
  // The latest step, so the drag timer never calls a stale render's model.
  app.dragStep.current = (dir) => dragScrollStep(app, dir);
  useEffect(() => () => stopDragScroll(app), []);
  useInput((input, key) => onInput(app, input, key));
  return renderApp(app);
}
