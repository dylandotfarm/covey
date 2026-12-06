import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A test that names no COVEY_HOME must not write the daemon.json of the
// machine that runs the tests. acp.test.ts once applied `sonnet` with scope
// `machine`, and the daemon on that machine read it at its next restart.
//
// This file points HOME and XDG_DATA_HOME at a fake home first. Then a guard
// that fails writes into the fake home, and never into a real one.
const fake = mkdtempSync(join(tmpdir(), "covey-fake-home-"));
process.env.HOME = fake;
process.env.XDG_DATA_HOME = join(fake, ".local", "share");
process.env.APPDATA = join(fake, "AppData");
delete process.env.COVEY_HOME;
delete process.env.COVEY_PROJECTS;
const { dataDir, projectsDir, saveMachineSettings, testScratchDir } = await import("./config.js");

test("a test with no COVEY_HOME gets a scratch directory, not the real one", (t) => {
  t.after(() => rmSync(fake, { recursive: true, force: true }));
  const scratch = testScratchDir();
  assert.ok(scratch, "node's test runner starts this file, so the guard must see it");
  assert.ok(!scratch.startsWith(fake), "the scratch directory is outside the home directory");
  assert.equal(dataDir(), scratch);
  assert.equal(projectsDir(), join(scratch, "projects"));

  saveMachineSettings({ defaultModel: "sonnet" });
  assert.equal(JSON.parse(readFileSync(join(scratch, "daemon.json"), "utf8")).defaultModel, "sonnet");
  for (const real of [join(fake, ".local", "share", "covey"), join(fake, "Library"), join(fake, "AppData"), join(fake, ".covey")]) {
    assert.ok(!existsSync(real), `nothing is written to ${real}`);
  }
});

test("COVEY_HOME still wins over the scratch directory", (t) => {
  const home = mkdtempSync(join(tmpdir(), "covey-home-"));
  process.env.COVEY_HOME = home;
  t.after(() => { delete process.env.COVEY_HOME; rmSync(home, { recursive: true, force: true }); });
  assert.equal(dataDir(), home);
  assert.equal(projectsDir(), join(home, "projects"));
});
