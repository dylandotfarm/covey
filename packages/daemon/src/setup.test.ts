/**
 * The setup checklist (#252). Every row that is not ready names which of its
 * causes it is (#132), and the first-run chat starts with the checklist and,
 * only when Claude Code can answer, with a turn.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { MachineInfo, SetupRow, SystemNoteItem, UserMessageItem } from "@covey/protocol";
import { SETUP_TURN } from "@covey/client";
import { Db } from "./db.js";
import { Engine } from "./engine.js";
import { androidRow, claudeRow, CLAUDE_INSTALL, forgeRow, tailscaleRow, type Probe } from "./setup.js";

const out = (code: number, text: string): Probe => ({ code, out: text });
const missing: Probe = { missing: true };

test("the Claude Code row tells not installed, not logged in, logged in and unreadable apart", () => {
  const none = claudeRow(null, false, null, null);
  assert.equal(none.cause, "not-installed");
  assert.equal(none.command, CLAUDE_INSTALL);

  const out1 = claudeRow("/usr/bin/claude", true, out(0, "2.1.3 (Claude Code)"), out(1, '{"loggedIn": false, "authMethod": "none"}'));
  assert.deepEqual([out1.ok, out1.cause, out1.detail, out1.command], [false, "logged-out", "2.1.3, not logged in", "claude /login"]);

  const ok = claudeRow("/usr/bin/claude", true, out(0, "2.1.3 (Claude Code)"), out(0, '{"loggedIn": true, "authMethod": "claude.ai", "email": "someone@example.com"}'));
  assert.deepEqual([ok.ok, ok.cause, ok.command], [true, null, null]);
  assert.equal(ok.detail, "2.1.3, logged in with claude.ai");
  assert.doesNotMatch(JSON.stringify(ok), /someone@example/, "a row never repeats the account");

  const odd = claudeRow("/usr/bin/claude", true, out(0, "2.1.3"), out(1, "error: unknown command 'auth'"));
  assert.equal(odd.cause, "unreadable");
  assert.match(odd.detail, /unknown command/);
});

test("a claude the PATH does not reach is logged in to by its whole path", () => {
  const r = claudeRow("/home/r/.local/bin/claude", false, null, out(1, '{"loggedIn": false}'));
  assert.equal(r.command, "/home/r/.local/bin/claude /login");
});

test("the gh row reads the words, because gh exits 0 with a token it cannot use", () => {
  assert.equal(forgeRow("gh", missing).cause, "not-installed");
  assert.match(forgeRow("gh", missing).hint ?? "", /cli\.github\.com/);
  const out1 = forgeRow("gh", out(1, "You are not logged into any GitHub hosts. To log in, run: gh auth login"));
  assert.deepEqual([out1.cause, out1.command], ["logged-out", "gh auth login"]);
  const bad = forgeRow("gh", out(0, "github.com\n  X Failed to log in to github.com using token (GH_TOKEN)\n  - The token in GH_TOKEN is invalid."));
  assert.deepEqual([bad.ok, bad.cause], [false, "expired"]);
  const ok = forgeRow("gh", out(0, "github.com\n  ✓ Logged in to github.com account somebody (/home/x/.config/gh/hosts.yml)\n  - Token: gho_****"));
  assert.deepEqual([ok.ok, ok.detail], [true, "logged in to github.com"]);
  assert.doesNotMatch(ok.detail, /somebody/);
  assert.equal(forgeRow("glab", missing).need, "optional");
});

test("the Tailscale row tells not installed, not running, logged out, waiting and switched off apart", () => {
  assert.equal(tailscaleRow(missing, "linux").cause, "not-installed");
  assert.match(tailscaleRow(missing, "linux").command ?? "", /tailscale\.com\/install\.sh/);
  assert.equal(tailscaleRow(missing, "darwin").command, null);
  const down = tailscaleRow(out(1, "failed to connect to local tailscaled; it doesn't appear to be running"), "linux");
  assert.deepEqual([down.cause, down.command], ["not-running", "sudo systemctl enable --now tailscaled"]);
  assert.deepEqual([tailscaleRow(out(0, '{"BackendState":"NeedsLogin"}'), "linux").cause, tailscaleRow(out(0, '{"BackendState":"NeedsLogin"}'), "linux").command], ["logged-out", "sudo tailscale up"]);
  assert.equal(tailscaleRow(out(0, '{"BackendState":"NeedsLogin"}'), "darwin").command, "tailscale up");
  const wait = tailscaleRow(out(0, '{"BackendState":"NeedsMachineAuth"}'), "linux");
  assert.deepEqual([wait.cause, wait.command], ["logged-out", null]);
  assert.match(wait.hint ?? "", /admin/);
  assert.equal(tailscaleRow(out(0, '{"BackendState":"Stopped"}'), "linux").cause, "not-running");
  const ok = tailscaleRow(out(0, '{"BackendState":"Running","Self":{"DNSName":"pi.tail1234.ts.net."}}'), "linux");
  assert.deepEqual([ok.ok, ok.detail], [true, "on the tailnet as pi.tail1234.ts.net"]);
});

test("the Android SDK row says which name pointed nowhere", () => {
  assert.equal(androidRow({ path: "/sdk", rejected: null }).ok, true);
  const bad = androidRow({ path: null, rejected: { source: "ANDROID_HOME", path: "/gone" } });
  assert.deepEqual([bad.cause, bad.need], ["unreadable", "optional"]);
  assert.match(bad.detail, /ANDROID_HOME names \/gone/);
  assert.equal(androidRow({ path: null, rejected: null }).cause, "not-installed");
});

// ---- the first-run chat ------------------------------------------------------

const MACHINE: MachineInfo = {
  machineId: "m1", name: "pi", os: "linux", arch: "arm64", homeDir: "/tmp", daemonVersion: "0",
  protocolVersion: 1, capabilities: { claude: true, worktrees: true, moveThreads: true, providers: ["claude"] },
  settings: { defaultModel: null, defaultPermissionMode: null, defaultStreaming: null },
};

function fakeQuery(prompt: AsyncIterable<SDKUserMessage>, options: Options): Query {
  let stop: (() => void) | null = null;
  options.abortController?.signal.addEventListener("abort", () => stop?.());
  void (async () => { for await (const _ of prompt) { /* nothing to answer */ } })();
  return {
    async *[Symbol.asyncIterator]() { await new Promise<void>((r) => (stop = r)); },
    supportedCommands: async () => [],
    interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
    backgroundTasks: async () => true,
  } as unknown as Query;
}

const ROW = (id: SetupRow["id"], ok: boolean): SetupRow => ({
  id, label: id, need: id === "claude" ? "required" : "recommended", ok,
  cause: ok ? null : "logged-out", detail: ok ? "logged in" : "not logged in", command: ok ? null : `${id} login`, hint: null,
});

function chatEngine(t: { after(fn: () => void): void }, rows: SetupRow[]) {
  const dir = mkdtempSync(join(tmpdir(), "covey-setup-"));
  const db = new Db(dir);
  let reads = 0;
  const engine = new Engine(db, { ...MACHINE, projectsDir: join(dir, "projects") }, {
    spawn: ({ prompt, options }) => fakeQuery(prompt, options),
    setupChecklist: async () => { reads++; return rows; },
  });
  t.after(() => { engine.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const items = (threadId: string) => engine.threadSnapshot(threadId).items;
  return { engine, items, reads: () => reads };
}

test("a first-run chat starts with the checklist and a turn when Claude Code is ready", async (t) => {
  const c = chatEngine(t, [ROW("claude", true), ROW("gh", false)]);
  const { threadId, setup } = await c.engine.openChat({ setup: true });
  assert.deepEqual(setup?.map((r) => r.id), ["claude", "gh"], "the answer carries the rows, so the client reads them once");
  assert.equal(c.reads(), 1);
  const note = c.items(threadId).find((i) => i.kind === "note") as SystemNoteItem;
  assert.match(note.text, /Setup checklist for pi/);
  assert.match(note.text, /!gh login/);
  const said = c.items(threadId).find((i) => i.kind === "user") as UserMessageItem;
  assert.equal(said.text, SETUP_TURN);
  assert.equal(said.system, true, "covey wrote it, so it reads as covey's");
});

test("with Claude Code not ready, the first-run chat names the login and starts no turn", async (t) => {
  const c = chatEngine(t, [ROW("claude", false), ROW("gh", false)]);
  const { threadId } = await c.engine.openChat({ setup: true });
  const note = c.items(threadId).find((i) => i.kind === "note") as SystemNoteItem;
  assert.equal(note.tone, "warning");
  assert.match(note.text, /^To log in to Claude Code, type !claude login here\./);
  assert.equal(c.items(threadId).some((i) => i.kind === "user"), false, "no turn that would only fail");
});

test("a chat that already exists is not set up again, and a plain open reads nothing", async (t) => {
  const c = chatEngine(t, [ROW("claude", true)]);
  const first = await c.engine.openChat();
  assert.equal(c.reads(), 0);
  const again = await c.engine.openChat({ setup: true });
  assert.equal(again.threadId, first.threadId);
  assert.equal(again.setup, undefined);
  assert.equal(c.reads(), 0, "the reader has been here before");
  assert.equal(c.items(first.threadId).length, 0);
});
