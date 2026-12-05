/**
 * The one place the app loads `termScreen.ts`, and so `@xterm/headless` (#253).
 *
 * A module that throws while it loads takes the whole bundle with it: the first
 * `!` build did, and the phone showed a gray screen before any code of the app
 * ran. So nothing that runs at start imports the terminal screen. The holder
 * asks for it here, when a `!` run opens, and a failure comes back as a value.
 *
 * The `require` is inside the function on purpose. Metro bundles it with the
 * rest, but runs the module only when the function runs.
 */
import type { PhoneScreen } from "./termScreen";

export type ScreenModule = { PhoneScreen: new (cols: number, rows: number) => PhoneScreen };

export type ScreenLoad = { ok: true; PhoneScreen: ScreenModule["PhoneScreen"] } | { ok: false; error: string };

const requireScreen = (): ScreenModule => require("./termScreen") as ScreenModule;

/** Load the terminal screen. Never throws; a failure names the error. */
export function loadScreen(load: () => ScreenModule = requireScreen): ScreenLoad {
  try {
    return { ok: true, PhoneScreen: load().PhoneScreen };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `The terminal screen could not load: ${msg}` };
  }
}
