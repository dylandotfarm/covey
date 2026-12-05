/**
 * The `navigator` that `@xterm/headless` reads when its module loads (#253).
 *
 * The library's platform module runs, at load time:
 * `isNode = typeof process !== "undefined" && "title" in process`, and then
 * `isNode ? "node" : navigator.userAgent` and `navigator.platform`. React Native
 * defines a `process` without `title` and a `navigator` without `userAgent`, so
 * the library took the browser branch, got `undefined`, and `undefined.includes`
 * threw while the bundle loaded. The app stopped before it drew: a gray screen.
 *
 * `termScreen.ts` imports this file before the library. Metro keeps the order of
 * imports, so this runs first. A browser, or node, already has both strings and
 * is left alone.
 */
export interface NavigatorLike {
  userAgent?: unknown;
  platform?: unknown;
}

/** Give a `navigator` the two strings the library reads, when it has none. */
export function fillNavigator(nav: NavigatorLike): void {
  if (typeof nav.userAgent !== "string") nav.userAgent = "ReactNative";
  if (typeof nav.platform !== "string") nav.platform = "";
}

const g = globalThis as { navigator?: NavigatorLike };
if (g.navigator === undefined) g.navigator = {};
fillNavigator(g.navigator);
