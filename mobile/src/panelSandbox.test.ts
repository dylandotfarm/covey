/**
 * The panel code under React Native's globals (#249). The gray screen of
 * 2026-12-05 (#253) was a library that read `navigator.userAgent` while the app
 * started; nobody had run the code anywhere that lacks one. This bundles the
 * real `PanelBoxView` and `PanelCard` with esbuild, with `react-native` taken
 * from `react-native-web`, and runs the bundle in a `vm` whose globals are
 * React Native's: a `process` with no `title`, a `navigator` with no
 * `userAgent`, and no `document` and no `window.document`.
 *
 * What it proves: the module graph loads and renders to markup with no browser
 * and no `navigator.userAgent`, and a painter that throws shows its sentence in
 * the box. What it does not: it is `react-native-web`, not React Native; it is
 * V8, not Hermes; and no pixel was drawn.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const pkg = (name: string) => join(here, "..", "..", "packages", name, "dist", "index.js");

const entry = `
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import { PanelBoxView, PanelGuard } from ${JSON.stringify(join(here, "PanelBoxView.tsx"))};
import { loadPanels } from ${JSON.stringify(join(here, "panelLoader.ts"))};
export const render = (box, load) => renderToStaticMarkup(createElement(PanelBoxView, { box, load }));
export const guardState = (message) => PanelGuard.getDerivedStateFromError(new Error(message));
class Failed extends PanelGuard { constructor(p) { super(p); this.state = PanelGuard.getDerivedStateFromError(new Error("navigator.userAgent is undefined")); } }
export const renderFailedGuard = (title) => renderToStaticMarkup(createElement(Failed, { title }, createElement("b", null, "must not show")));
export const loadReal = () => { const r = loadPanels(); return r.ok ? "ok" : r.error; };
`;

function bundle(): string {
  const out = buildSync({
    stdin: { contents: entry, resolveDir: here, loader: "tsx", sourcefile: "entry.tsx" },
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", logLevel: "silent",
    alias: { "react-native": require.resolve("react-native-web"), "@covey/client": pkg("client"), "@covey/protocol": pkg("protocol") },
    define: { "process.env.NODE_ENV": '"production"', __DEV__: "false" },
    nodePaths: [join(here, "..", "node_modules")],
  });
  return out.outputFiles[0]!.text;
}

/** Load the bundle as React Native would: no `navigator.userAgent`, no `process.title`, no DOM. */
function load(): { render(box: unknown, load?: () => unknown): string; loadReal(): string; guardState(message: string): unknown; renderFailedGuard(title: string): string } {
  const sandbox: Record<string, unknown> = {
    process: { env: { NODE_ENV: "production" } }, navigator: { product: "ReactNative" }, console, setTimeout, clearTimeout, setImmediate,
    queueMicrotask, TextEncoder, TextDecoder, URL, performance, __DEV__: false,
    // The renderer of the test (react-dom/server) asks for one; the code under test never does. An inert one keeps a real port from holding node open.
    MessageChannel: class { port1 = { onmessage: null, postMessage() {} }; port2 = { postMessage() {} }; },
  };
  sandbox.globalThis = sandbox; sandbox.self = sandbox; sandbox.window = sandbox;
  vm.createContext(sandbox);
  const mod = { exports: {} as Record<string, unknown> };
  sandbox.module = mod; sandbox.exports = mod.exports;
  vm.runInContext(bundle(), sandbox, { filename: "panel-bundle.js" });
  return mod.exports as never;
}

const box = {
  key: "/files/files", extension: "files", id: "files", place: "sidebar", title: "Folder", state: "ok", tone: "ok",
  lines: [
    { kind: "text", label: "time", text: "10:00:00" },
    { kind: "text", label: "files", text: "3" },
    { kind: "status", label: "folder", text: "has files", tone: "ok" },
  ],
};

test("the painter loads under React Native's globals and paints the three rows", () => {
  const m = load();
  assert.equal(m.loadReal(), "ok", "the lazy require resolves");
  const html = m.render(box);
  const text = html.replace(/<[^>]+>/g, "|").split("|").map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(text, ["Folder", "time:", "10:00:00", "files:", "3", "folder:", "has files"]);
});

test("a failing panel shows its reason inside the box", () => {
  const html = load().render({ ...box, state: "failed", tone: "error", notice: "the folder is locked", lines: [] });
  assert.match(html, /the folder is locked/);
  assert.match(html, /Folder/);
});

test("a painter that cannot load says so in the box; a boundary that caught an error shows the error and not its children", () => {
  const m = load();
  const cannot = m.render(box, () => ({ ok: false, error: "Cannot find module './PanelCard'" }));
  assert.match(cannot, /the panel Folder could not be painted: Cannot find module/);
  // react-dom/server never calls an error boundary, so the catching itself is React's and is not run here:
  // what is run is what the boundary derives from an error, and what it paints from that state.
  assert.equal((m.guardState("boom") as { error: string }).error, "boom");
  const painted = m.renderFailedGuard("Folder");
  assert.match(painted, /the panel Folder could not be painted: navigator.userAgent is undefined/);
  assert.doesNotMatch(painted, /must not show/);
});
