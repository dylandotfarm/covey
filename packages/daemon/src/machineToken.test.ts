/**
 * The machine token is no setting (#319).
 *
 * An agent reads `daemon.json` to find a setting, and a token it reads goes
 * into the model's context. So the token and the peer list, which carries the
 * other machines' tokens, are in files of their own, and a `daemon.json`
 * written before this gives them up at the next start. A rotation makes a new
 * token, writes it first, and closes the sockets the old one let in.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.COVEY_HOME = mkdtempSync(join(tmpdir(), "covey-token-"));

const { dataDir, knownTokens, loadDaemonConfig, readPeers, saveMachineSettings } = await import("./config.js");
const { DaemonToken } = await import("./daemonToken.js");

const file = (name: string) => join(dataDir(), name);
const json = (name: string) => JSON.parse(readFileSync(file(name), "utf8")) as Record<string, unknown>;

test("an older daemon.json gives up its token and its peers, and the machine keeps the same token", () => {
  writeFileSync(file("daemon.json"), JSON.stringify({ machineId: "m1", name: "box", token: "old-token-123", port: 3790, bind: "tailnet", peers: [{ name: "mac", url: "ws://mac:3790", token: "mac-token-456" }] }) + "\n");
  const cfg = loadDaemonConfig();
  assert.equal(cfg.token, "old-token-123", "the phones that hold it still get in");
  assert.equal(readFileSync(file("token"), "utf8").trim(), "old-token-123");
  assert.equal(statSync(file("token")).mode & 0o777, 0o600, "only the owner reads it");
  assert.deepEqual(readPeers(), [{ name: "mac", url: "ws://mac:3790", token: "mac-token-456" }]);
  const left = json("daemon.json");
  assert.equal("token" in left, false, "daemon.json holds no token");
  assert.equal("peers" in left, false, "and no peer's token");
  assert.equal(left.name, "box", "the settings stay where they were");
  assert.deepEqual(knownTokens(cfg.token), ["old-token-123", "mac-token-456"]);

  // A setting written later does not bring the token back.
  saveMachineSettings({ defaultModel: "sonnet" });
  assert.equal("token" in json("daemon.json"), false);
  assert.equal(loadDaemonConfig().token, "old-token-123");
});

test("a new machine writes its token to the token file and never to daemon.json", () => {
  process.env.COVEY_HOME = mkdtempSync(join(tmpdir(), "covey-token-new-"));
  const cfg = loadDaemonConfig();
  assert.match(cfg.token, /^[0-9a-f]{48}$/);
  assert.equal("token" in json("daemon.json"), false);
  assert.equal(readFileSync(file("token"), "utf8").trim(), cfg.token);
  assert.equal(existsSync(file("peers.json")), false, "no peer list until the TUI sends one");
});

test("a rotation writes the new token first, then closes every socket the old one let in", () => {
  const written: string[] = [];
  const token = new DaemonToken("old", (t) => written.push(t));
  let closed = 0;
  token.onRotate(() => { closed++; });
  const forget = token.onRotate(() => { closed += 10; });
  forget();
  const next = token.rotate();
  assert.notEqual(next, "old");
  assert.deepEqual(written, [next]);
  assert.equal(token.current, next);
  assert.equal(closed, 1, "a socket that closed first is forgotten");
  token.rotate();
  assert.equal(closed, 1, "a socket is closed once");
});
