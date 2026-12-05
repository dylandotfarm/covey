/**
 * The sample extension in `examples/extensions/box-status` is what the skill and
 * the docs point at, so it must stay a valid extension that prints valid rows,
 * and it must stay off until a person copies and approves it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readExtensionFiles, readManifest } from "./extensions.js";
import { readPanelOutput } from "./panelConfig.js";

const dir = fileURLToPath(new URL("../../../examples/extensions/box-status", import.meta.url));

test("the sample reads as an extension with one sidebar panel", () => {
  const read = readExtensionFiles(dir);
  assert.ok(!("error" in read), "error" in read ? read.error : "");
  const manifest = readManifest("box-status", (read as { files: Map<string, Buffer> }).files);
  assert.ok(!("error" in manifest), "error" in manifest ? manifest.error : "");
  const m = manifest as Exclude<typeof manifest, { error: string }>;
  assert.deepEqual(m.panels.map((p) => [p.id, p.place]), [["box", "sidebar"]]);
  assert.deepEqual(m.secrets, []);
  assert.deepEqual(m.actions.map((a) => a.id), ["box-load"]);
  assert.deepEqual(m.references.map((r) => r.prefix), ["BOX-"]);
  assert.equal(existsSync(join(dir, "README.md")), true);
});

test("the sample prints rows of every kind and every tone, and names no path of one machine", () => {
  const out = execFileSync(process.execPath, [join(dir, "panel.mjs")], { encoding: "utf8" });
  const answer = readPanelOutput(out);
  assert.ok(!("error" in answer), "error" in answer ? answer.error : "");
  const rows = (answer as { rows: { kind: string; tone?: string }[] }).rows;
  assert.deepEqual([...new Set(rows.map((r) => r.kind))].sort(), ["link", "meter", "status", "text"]);
  assert.deepEqual([...new Set(rows.filter((r) => r.tone).map((r) => r.tone))].sort(), ["error", "idle", "ok", "warn"]);
  const files = ["panel.mjs", "load.mjs", "covey-extension.json", "README.md"].map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  assert.doesNotMatch(files, /\/home\/|\/Users\//, "no path of one machine");
});

test("the sample action prints one line and takes no argument", () => {
  const out = execFileSync(process.execPath, [join(dir, "load.mjs")], { encoding: "utf8" });
  assert.match(out, /^load on .+: \d+\.\d\d \d+\.\d\d \d+\.\d\d\n$/);
});

test("the failure flag makes the sample fail with its reason on stderr", () => {
  const flag = join(tmpdir(), "covey-box-status-fail");
  writeFileSync(flag, "");
  try {
    const r = spawnSync(process.execPath, [join(dir, "panel.mjs")], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr.split("\n")[0]!, /sample failure: remove .*covey-box-status-fail to recover/);
    assert.equal(r.stdout, "");
  } finally { unlinkSync(flag); }
});
