/**
 * The setup checklist (#252): what this machine has, and the one thing to do
 * about each tool it lacks.
 *
 * Every row is read here, on the daemon's machine, for the reason
 * `resources.ts` gives: an agent inherits the daemon's environment, so the
 * daemon's answer is the one that counts. Each probe is one process with a
 * timeout, and none of them changes anything.
 *
 * Covey never handles a credential. A row that wants a login names the tool's
 * own flow as a `!` command (#244), and the reader runs it in a thread. The
 * detail of a row never quotes what a tool printed about an account, because
 * that text names the account.
 *
 * Every row that is not `ok` names its cause (`SetupCause`), because "not
 * ready" for five different problems is #132 again.
 *
 * The parsers are pure and take what a probe returned, so a test needs no
 * tool installed.
 */
import { execFile } from "node:child_process";
import { delimiter, isAbsolute, join } from "node:path";
import { existsSync } from "node:fs";
import type { SetupCause, SetupRow } from "@covey/protocol";
import { androidSdk, type SdkSearch } from "./appBuild.js";
import { MOBILE_DIR } from "./apk.js";
import { resolveClaude, parseVersion } from "./claudeBinary.js";
import { claudePathSetting } from "./config.js";
import { tailscaleBinary } from "./tailscale.js";

/** How long one probe may take. `claude auth status` starts a whole CLI. */
const PROBE_TIMEOUT_MS = 15_000;

/** What one probe returned. `missing` is a program that is not there to run. */
export type Probe = { code: number; out: string; missing?: false } | { missing: true };

export type Runner = (file: string, args: string[]) => Promise<Probe>;

/** Run a program and keep its exit code and both streams. Never throws. */
export const runProbe: Runner = (file, args) => new Promise((resolve) => {
  execFile(file, args, { timeout: PROBE_TIMEOUT_MS, env: { ...process.env, NO_COLOR: "1" } }, (err, stdout, stderr) => {
    const e = err as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean }) | null;
    if (e?.code === "ENOENT") { resolve({ missing: true }); return; }
    const code = !e ? 0 : typeof e.code === "number" ? e.code : e.killed ? 124 : 1;
    resolve({ code, out: `${stdout}\n${stderr}`.trim() });
  });
});

function row(base: Pick<SetupRow, "id" | "label" | "need">, ok: boolean, cause: SetupCause | null, detail: string, command: string | null = null, hint: string | null = null): SetupRow {
  return { ...base, ok, cause: ok ? null : cause, detail, command: ok ? null : command, hint: ok ? null : hint };
}

/** The first line of a tool's answer, short, for a row that could not be read. */
function firstLine(out: string): string {
  const line = out.split("\n").map((l) => l.trim()).find(Boolean) ?? "no output";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}

// ---- Claude Code ------------------------------------------------------------

const CLAUDE = { id: "claude", label: "Claude Code", need: "required" } as const;
export const CLAUDE_INSTALL = "curl -fsSL https://claude.ai/install.sh | bash";

/**
 * The Claude Code row. `path` is the `claude` covey runs, or null; `onPath` is
 * whether a bare `claude` reaches it, because a `!` command runs with the
 * daemon's PATH and the native installer writes to a directory that PATH may
 * not hold.
 */
export function claudeRow(path: string | null, onPath: boolean, version: Probe | null, status: Probe | null): SetupRow {
  if (!path) return row(CLAUDE, false, "not-installed", "not installed", CLAUDE_INSTALL);
  const name = onPath ? "claude" : path;
  const v = version && !version.missing && version.code === 0 ? parseVersion(version.out) : null;
  if (!status || status.missing) return row(CLAUDE, false, "unreadable", `${path} would not run`, null, "Install it again, or pick another `claude` on the machine's control panel");
  let parsed: { loggedIn?: unknown; authMethod?: unknown } | null = null;
  try { parsed = JSON.parse(status.out.slice(status.out.indexOf("{"))); } catch { parsed = null; }
  if (!parsed || typeof parsed.loggedIn !== "boolean") {
    return row(CLAUDE, false, "unreadable", `\`claude auth status\` said: ${firstLine(status.out)}`, `${name} /login`);
  }
  const at = v ? `${v}, ` : "";
  if (!parsed.loggedIn) return row(CLAUDE, false, "logged-out", `${at}not logged in`, `${name} /login`);
  const how = typeof parsed.authMethod === "string" && parsed.authMethod !== "none" ? ` with ${parsed.authMethod}` : "";
  return row(CLAUDE, true, null, `${at}logged in${how}`);
}

// ---- gh and glab -------------------------------------------------------------

const GH = { id: "gh", label: "GitHub CLI", need: "recommended" } as const;
const GLAB = { id: "glab", label: "GitLab CLI", need: "optional" } as const;

/**
 * The row for `gh auth status` or `glab auth status`.
 *
 * Both exit 0 when one host is fine and another is not, and `gh` exits 0 with
 * a token it cannot use, so the words decide and the exit code only breaks a
 * tie. The detail never repeats the account name the tool printed.
 */
export function forgeRow(which: "gh" | "glab", status: Probe): SetupRow {
  const base = which === "gh" ? GH : GLAB;
  const install = which === "gh" ? "https://cli.github.com" : "https://gitlab.com/gitlab-org/cli";
  const login = `${which} auth login`;
  if (status.missing) return row(base, false, "not-installed", "not installed", null, `Install it from ${install}`);
  const out = status.out;
  if (/not logged in|no .*hosts|has not been authenticated|no token/i.test(out)) return row(base, false, "logged-out", "not logged in", login);
  if (/invalid|expired|401|failed to log in|bad credentials/i.test(out)) return row(base, false, "expired", "the saved login no longer works", login);
  if (/logged in to/i.test(out) && status.code === 0) {
    const hosts = [...new Set([...out.matchAll(/logged in to (\S+)/gi)].map((m) => m[1]!))];
    return row(base, true, null, `logged in to ${hosts.join(", ")}`);
  }
  return row(base, false, status.code === 0 ? "unreadable" : "logged-out", `\`${which} auth status\` said: ${firstLine(out)}`, login);
}

// ---- Tailscale -------------------------------------------------------------

const TAILSCALE = { id: "tailscale", label: "Tailscale", need: "recommended" } as const;

/**
 * The Tailscale row, from `tailscale status --json`. A phone and a second
 * machine reach this one over the tailnet, so a machine that is not on one
 * works alone.
 */
export function tailscaleRow(status: Probe, platform: NodeJS.Platform = process.platform): SetupRow {
  const sudo = platform === "linux" ? "sudo " : "";
  const up = `${sudo}tailscale up`;
  if (status.missing) {
    return platform === "linux"
      ? row(TAILSCALE, false, "not-installed", "not installed", "curl -fsSL https://tailscale.com/install.sh | sh")
      : row(TAILSCALE, false, "not-installed", "not installed", null, "Install it from https://tailscale.com/download");
  }
  let s: { BackendState?: unknown; Self?: { DNSName?: unknown } } | null = null;
  try { s = JSON.parse(status.out.slice(status.out.indexOf("{"))); } catch { s = null; }
  const state = typeof s?.BackendState === "string" ? s.BackendState : null;
  if (!state) {
    return /connect|tailscaled|not running|no such file/i.test(status.out)
      ? row(TAILSCALE, false, "not-running", "the Tailscale service does not run", platform === "linux" ? "sudo systemctl enable --now tailscaled" : null, platform === "linux" ? null : "Open the Tailscale app")
      : row(TAILSCALE, false, "unreadable", `\`tailscale status\` said: ${firstLine(status.out)}`);
  }
  if (state === "Running") {
    const name = typeof s?.Self?.DNSName === "string" ? s.Self.DNSName.replace(/\.$/, "") : "";
    return row(TAILSCALE, true, null, name ? `on the tailnet as ${name}` : "on the tailnet");
  }
  if (state === "NeedsLogin") return row(TAILSCALE, false, "logged-out", "not logged in", up);
  if (state === "NeedsMachineAuth") return row(TAILSCALE, false, "logged-out", "logged in, and waiting for an admin of the tailnet to approve this machine", null, "Approve it at https://login.tailscale.com/admin/machines");
  if (state === "Stopped") return row(TAILSCALE, false, "not-running", "installed and switched off", up);
  return row(TAILSCALE, false, "not-running", `Tailscale says ${state}`, up);
}

// ---- Android SDK ------------------------------------------------------------

const ANDROID = { id: "android", label: "Android SDK", need: "optional" } as const;

/** The Android SDK row: only the phone app's build on this machine needs it. */
export function androidRow(sdk: SdkSearch): SetupRow {
  if (sdk.path) return row(ANDROID, true, null, `at ${sdk.path}, for the phone app's build`);
  if (sdk.rejected) return row(ANDROID, false, "unreadable", `${sdk.rejected.source} names ${sdk.rejected.path}, which is not a directory`, null, "Point it at the SDK, or remove it");
  return row(ANDROID, false, "not-installed", "not installed; only the phone app's build needs it", null, "Install Android Studio, or its command-line tools, from https://developer.android.com/studio");
}

// ---- the whole checklist -----------------------------------------------------

/** True when a bare `claude` on this PATH is the file covey runs. */
function onPath(path: string): boolean {
  const name = process.platform === "win32" ? "claude.exe" : "claude";
  const first = (process.env.PATH ?? "").split(delimiter).filter((d) => d && isAbsolute(d)).map((d) => join(d, name)).find((p) => existsSync(p));
  return first === path;
}

/** Every row, read now, in the order a reader should mend them. */
export async function setupChecklist(run: Runner = runProbe): Promise<SetupRow[]> {
  const claude = resolveClaude(claudePathSetting()).path;
  const [version, status, gh, glab, ts, sdk] = await Promise.all([
    claude ? run(claude, ["--version"]) : null,
    claude ? run(claude, ["auth", "status"]) : null,
    run("gh", ["auth", "status"]),
    run("glab", ["auth", "status"]),
    run(tailscaleBinary() ?? "tailscale", ["status", "--json"]),
    androidSdk(MOBILE_DIR),
  ]);
  return [
    claudeRow(claude, claude ? onPath(claude) : false, version, status),
    forgeRow("gh", gh),
    tailscaleRow(ts),
    forgeRow("glab", glab),
    androidRow(sdk),
  ];
}
