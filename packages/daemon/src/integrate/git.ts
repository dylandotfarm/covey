/**
 * The `git` reads of the integration half. They are covey's own and no
 * forge's: a commit range is a fact of the repository, so every forge, and the
 * mode with no forge, gets the same answer from the same code.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BranchCommit } from "./forge.js";

const run = promisify(execFile);
const CALL_TIMEOUT_MS = 30_000;

/** Split `<sha>\t<subject>` lines. Kept pure so a test can feed it real output. */
export function parseRevList(stdout: string): BranchCommit[] {
  const commits: BranchCommit[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) {
      commits.push({ sha: line.trim(), subject: "" });
      continue;
    }
    commits.push({ sha: line.slice(0, tab).trim(), subject: line.slice(tab + 1).trim() });
  }
  return commits;
}

/**
 * `git rev-list origin/<base>..origin/<branch>` in a checkout, newest first.
 * `origin/<branch>` is a local ref and goes stale, and a stale ref is exactly
 * what the audit must not read: the commits it looks for were pushed a minute
 * ago. So the forge fetches once and shares the one fetch between every branch.
 */
export function revListIn(cwd: string): (base: string, branch: string) => Promise<BranchCommit[]> {
  let fetched: Promise<void> | null = null;
  const fetchOnce = () => (fetched ??= run("git", ["fetch", "--quiet", "origin"], { cwd, timeout: CALL_TIMEOUT_MS }).then(() => undefined, () => undefined));
  return async (base, branch) => {
    await fetchOnce();
    try {
      const { stdout } = await run("git", ["rev-list", "--format=%H%x09%s", "--no-commit-header", `origin/${base}..origin/${branch}`], { cwd, timeout: CALL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
      return parseRevList(stdout);
    } catch {
      return [];
    }
  };
}

/** Push a branch and set its upstream, before a forge opens a pull request for it. */
export async function pushBranch(cwd: string, branch: string): Promise<void> {
  await run("git", ["push", "--set-upstream", "origin", branch], { cwd, timeout: CALL_TIMEOUT_MS });
}
