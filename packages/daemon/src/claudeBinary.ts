/**
 * Which `claude` this machine's sessions run.
 *
 * Covey runs the Claude Code the user installed, not one it ships. The Agent
 * SDK is the protocol covey speaks, and `pathToClaudeCodeExecutable` points it
 * at the user's own binary on every query (`sdk.ts`). Two things follow. The
 * user's `claude update` reaches covey at the next session, so a model their
 * own Claude Code knows is a model every thread knows. And the work is done by
 * the Claude Code the user installed and signed in to.
 *
 * The SDK's platform binaries are not installed at all
 * (`ignoredOptionalDependencies` in pnpm-workspace.yaml), so there is no
 * fallback to one. A machine with no `claude` says so by name and runs
 * nothing.
 *
 * The lookup is a walk of the directories with `stat`, and no process, because
 * `sdk.ts` does it on every query: a `claude` installed after the daemon
 * started is found without a restart.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { ClaudeBinary } from "@covey/protocol";

const run = promisify(execFile);

/** How long `claude --version` may take. */
const VERSION_TIMEOUT_MS = 10_000;

/** How long `claude update` may take. It downloads about 200 MB. */
const UPDATE_TIMEOUT_MS = 15 * 60_000;

/** What the control panel and a refused session say when there is no `claude`. */
export const NO_CLAUDE =
  "There is no `claude` on this machine. Install Claude Code with `curl -fsSL https://claude.ai/install.sh | bash`, then sign in with `!claude /login` in a thread.";

/** The error a session gets when there is no `claude` to run. */
export class NoClaudeError extends Error {
  constructor(message = NO_CLAUDE) {
    super(message);
    this.name = "NoClaudeError";
  }
}

/**
 * The places the installers put `claude`, after the PATH.
 *
 * The daemon often starts from a service manager with a short PATH, and the
 * native installer writes to `~/.local/bin`, which such a PATH does not hold.
 */
export function wellKnownPlaces(home = homedir()): string[] {
  return [
    join(home, ".local", "bin", "claude"),
    join(home, ".claude", "local", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ];
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

function realOf(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * Every `claude` on this machine: the PATH in order, then the installers'
 * places. Two names for one file are one entry, the first name kept, because
 * a picker with two rows that do one thing makes the reader ask why.
 */
export function findClaudes(env: NodeJS.ProcessEnv = process.env, places: string[] = wellKnownPlaces()): string[] {
  const name = process.platform === "win32" ? "claude.exe" : "claude";
  const dirs = (env.PATH ?? "").split(delimiter).filter((d) => d && isAbsolute(d));
  const found: string[] = [];
  const seen = new Set<string>();
  for (const path of [...dirs.map((d) => join(d, name)), ...places]) {
    if (!isExecutable(path)) continue;
    const real = realOf(path);
    if (seen.has(real)) continue;
    seen.add(real);
    found.push(path);
  }
  return found;
}

/**
 * The `claude` covey runs now.
 *
 * `chosen` is `MachineSettings.claudePath`: a path the reader picked, or null
 * for the first `claude` covey finds. A chosen path that is gone falls back to
 * that first one and says so, because a reader who uninstalled one copy must
 * not lose every session on the machine.
 */
export interface ClaudeResolution {
  path: string | null;
  /** Why this is not what the setting asked for, or why there is none. */
  reason?: string;
}

export function resolveClaude(chosen: string | null, find: () => string[] = findClaudes): ClaudeResolution {
  if (chosen && isExecutable(chosen)) return { path: chosen };
  const first = find()[0] ?? null;
  if (!first) return { path: null, reason: chosen ? `${chosen} is not there, and ${NO_CLAUDE}` : NO_CLAUDE };
  return chosen ? { path: first, reason: `${chosen} is not there, so covey runs ${first}` } : { path: first };
}

/** `2.1.300` from `2.1.300 (Claude Code)`, or null. */
export function parseVersion(out: string): string | null {
  const m = /\d+\.\d+\.\d+/.exec(out);
  return m ? m[0] : null;
}

/** What `claude --version` says, or null when it will not run. */
export async function versionOf(path: string): Promise<string | null> {
  try {
    const { stdout } = await run(path, ["--version"], { timeout: VERSION_TIMEOUT_MS });
    return parseVersion(stdout);
  } catch { return null; }
}

/** Every `claude` on this machine, with the version each one reports. */
export async function claudeBinaries(paths: string[] = findClaudes()): Promise<ClaudeBinary[]> {
  return Promise.all(paths.map(async (path) => ({ path, version: await versionOf(path) })));
}

/** The Claude Code the SDK was built and tested with, from its `package.json`. */
export function testedVersion(): string | null {
  try {
    // The package's `exports` do not name `package.json`, so it is read from
    // beside the entry.
    const url = new URL("package.json", import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
    const pkg = JSON.parse(readFileSync(url, "utf8")) as { claudeCodeVersion?: string };
    return pkg.claudeCodeVersion ?? null;
  } catch { return null; }
}

function parts(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * A warning when the CLI is outside the range the SDK was tested with.
 *
 * The range is the SDK's own Claude Code and every later release of the same
 * minor line. A later patch is what `claude update` gives, and the SDK speaks
 * to it. An earlier one may not know a message the SDK sends, and another
 * minor line may have changed the protocol.
 */
export function versionWarning(running: string | null, tested: string | null): string | null {
  if (!running || !tested) return null;
  const r = parts(running);
  const t = parts(tested);
  if (!r || !t) return null;
  if (r[0] !== t[0] || r[1] !== t[1]) {
    return `Claude Code ${running} is outside the ${t[0]}.${t[1]}.x line covey was tested with (${tested}). Sessions may fail; update covey or Claude Code.`;
  }
  if (r[2] < t[2]) {
    return `Claude Code ${running} is older than the ${tested} covey was tested with. Run \`claude update\`.`;
  }
  return null;
}

/** Runs `claude update` and returns what it wrote. */
export async function runClaudeUpdate(path: string): Promise<string> {
  const { stdout, stderr } = await run(path, ["update"], { timeout: UPDATE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
  return [stdout, stderr].filter(Boolean).join("\n").trim();
}
