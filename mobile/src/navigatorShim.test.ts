/**
 * The gray screen of the first `!` build (#253): `@xterm/headless` threw while
 * it loaded under React Native's globals. This loads the real library in a node
 * `vm` whose globals are the ones React Native defines — a `process` with no
 * `title`, a `navigator` with no `userAgent` — and so tests the load and nothing
 * else. It is not Hermes and it is not a device.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { fillNavigator, type NavigatorLike } from "./navigatorShim";

const require = createRequire(import.meta.url);
const libPath = require.resolve("@xterm/headless");
const source = readFileSync(libPath, "utf8");

/** Load the library as React Native would, with `prepare` run on `navigator` first. */
function load(prepare?: (nav: NavigatorLike) => void): unknown {
  const navigator: NavigatorLike & { product: string } = { product: "ReactNative" };
  const sandbox: Record<string, unknown> = {
    process: { env: {} },
    navigator,
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  prepare?.(navigator);
  const mod = { exports: {} as { Terminal?: new (o: object) => unknown } };
  sandbox.module = mod;
  sandbox.exports = mod.exports;
  vm.runInContext(source, sandbox, { filename: libPath });
  assert.ok(mod.exports.Terminal, "the library exports Terminal");
  return new mod.exports.Terminal({ cols: 20, rows: 3 });
}

test("the library throws under React Native globals without the shim", () => {
  assert.throws(() => load(), /includes/);
});

test("the library loads and makes a Terminal once the shim has filled navigator", () => {
  assert.ok(load(fillNavigator));
});

test("fillNavigator leaves a navigator that already has both strings alone", () => {
  const nav: NavigatorLike = { userAgent: "Mozilla/5.0 (X11; Linux)", platform: "Linux x86_64" };
  fillNavigator(nav);
  assert.equal(nav.userAgent, "Mozilla/5.0 (X11; Linux)");
  assert.equal(nav.platform, "Linux x86_64");
});

test("termScreen imports the shim before the library", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "termScreen.ts"), "utf8");
  const shim = src.indexOf('import "./navigatorShim"');
  const lib = src.indexOf('from "@xterm/headless"');
  assert.ok(shim >= 0 && lib >= 0 && shim < lib);
});
