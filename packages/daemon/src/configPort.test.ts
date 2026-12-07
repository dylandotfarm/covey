/**
 * `daemon.json` and the port (#325). The port is `--port`, then
 * `COVEY_PORT`, then 3790. A new file repeats none of them, because each one
 * would be wrong for somebody: 3790 under `COVEY_PORT=3811`, and 3811 for a
 * later `covey daemon` started without it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.COVEY_HOME = mkdtempSync(join(tmpdir(), "covey-port-"));
const { dataDir, loadDaemonConfig } = await import("./config.js");

test("a new daemon.json holds no port, and the daemon still has one", () => {
  const file = join(dataDir(), "daemon.json");
  assert.equal(loadDaemonConfig({ port: 3811 }).port, 3811);
  assert.equal("port" in JSON.parse(readFileSync(file, "utf8")), false);
  assert.equal(loadDaemonConfig().port, 3790);
  // A port the reader writes in the file is read.
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), port: 3801 }));
  assert.equal(loadDaemonConfig().port, 3801);
  assert.equal(loadDaemonConfig({ port: 3811 }).port, 3811);
});
