import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertReadOnly, ghError } from "./integrate/gh.js";

export { ghError };

const run = promisify(execFile);

/**
 * `gh`, in a checkout, as the daemon resolves it.
 *
 * The repository pick reads through here, on the machine that holds the
 * login. A run's issues and pull requests go through the project's forge
 * (`integrate/forge.ts`) instead.
 */
export async function gh(cwd: string, args: string[], timeout = 20_000): Promise<{ ok: true; out: string } | { ok: false; error: string }> {
  // This helper reads. The guard makes that a rule rather than an intention:
  // a mutating command throws here instead of reaching the process table.
  assertReadOnly(args);
  try {
    const { stdout } = await run("gh", args, { cwd, timeout, maxBuffer: 8 << 20 });
    return { ok: true, out: stdout };
  } catch (e) {
    return { ok: false, error: ghError(e) };
  }
}
