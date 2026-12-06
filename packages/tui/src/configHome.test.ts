import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A TUI test that names no COVEY_CONFIG must not write the config.json of the
// reader who runs the tests. That file holds the saved machines and tokens.
//
// This file points HOME, XDG_CONFIG_HOME and APPDATA at a fake home first.
// Then a guard that fails writes into the fake home, and never into a real one.
const fake = mkdtempSync(join(tmpdir(), "covey-fake-home-"));
process.env.HOME = fake;
process.env.XDG_CONFIG_HOME = join(fake, ".config");
process.env.APPDATA = join(fake, "AppData");
delete process.env.COVEY_CONFIG;
const { configDir, saveConfig, testScratchDir } = await import("./config.js");

test("a test with no COVEY_CONFIG gets a scratch directory, not the real one", (t) => {
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  const scratch = testScratchDir();
  assert.ok(scratch, "node's test runner starts this file, so the guard must see it");
  assert.ok(!scratch.startsWith(fake), "the scratch directory is outside the home directory");
  assert.equal(configDir(), scratch);

  saveConfig({ machines: [], prefs: { theme: "test" } });
  assert.equal(JSON.parse(readFileSync(join(scratch, "config.json"), "utf8")).prefs.theme, "test");
  for (const real of [join(fake, ".config"), join(fake, "Library"), join(fake, "AppData")]) {
    assert.ok(!existsSync(real), `nothing is written to ${real}`);
  }
});

test("COVEY_CONFIG still wins over the scratch directory", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "covey-config-"));
  process.env.COVEY_CONFIG = dir;
  t.after(() => { delete process.env.COVEY_CONFIG; rmSync(dir, { recursive: true, force: true }); });
  assert.equal(configDir(), dir);
});
