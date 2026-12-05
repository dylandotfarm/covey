/**
 * What covey keeps of `gh` in its own code (#251, step 2).
 *
 * The GitHub forge is no longer here: it is the built-in extension at
 * `packages/daemon/extensions/github`, a preset of verbs that covey runs
 * through `preset.ts`. What stays is the guard for the one read that is
 * covey's own, the repository pick (`../gh.ts`), and the words for a `gh`
 * that failed.
 */

// ---- the read-only guard ----------------------------------------------------

/** The `gh` commands the read path may run, as `<command> <subcommand>`. */
const READ_ONLY_GH = new Set([
  "pr view",
  "pr list",
  "pr diff",
  "pr checks",
  "issue view",
  "issue list",
  "run view",
  "run list",
  "repo view",
  "repo list",
  "config get",
  "api",
]);

/**
 * Refuse any `gh` call that can change state. The read path passes every
 * argument list through here first, so a mutation cannot reach the process
 * table by mistake — a wrong subcommand throws instead.
 *
 * `gh api` needs its own test. A method other than GET, or any field flag,
 * makes the call a write however the path is spelled.
 */
export function assertReadOnly(args: string[]): void {
  const words = args.filter((a) => !a.startsWith("-"));
  const command = words[0] ?? "";
  const key = READ_ONLY_GH.has(command) ? command : `${command} ${words[1] ?? ""}`;
  if (!READ_ONLY_GH.has(key)) {
    throw new Error(`gh ${key.trim()} is not a read-only command; the read path refuses it`);
  }
  if (command !== "api") return;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-X" || a === "--method") {
      const method = (args[i + 1] ?? "").toUpperCase();
      if (method !== "GET") throw new Error(`gh api --method ${method} writes; the read path refuses it`);
    }
    if (a.startsWith("--method=")) {
      const method = a.slice("--method=".length).toUpperCase();
      if (method !== "GET") throw new Error(`gh api --method ${method} writes; the read path refuses it`);
    }
    // `-f` / `-F` / `--input` make gh send a body, which turns the call into a POST.
    if (a === "-f" || a === "-F" || a === "--field" || a === "--raw-field" || a === "--input") {
      throw new Error(`gh api ${a} sends a body, which writes; the read path refuses it`);
    }
  }
}

/**
 * What went wrong with a `gh` call, in words the user can act on. One
 * mapping for every caller, so a logged-out machine reads the same in a run's
 * issue list and in the repository pick.
 */
export function ghError(e: unknown): string {
  const err = e as { code?: string; stderr?: string; message?: string };
  if (err?.code === "ENOENT") return "gh is not installed on this machine";
  const text = String(err?.stderr ?? err?.message ?? e).trim();
  if (/auth login|not logged in|authentication/i.test(text)) return "gh is not logged in on this machine: run `gh auth login` there";
  return text.split("\n").filter(Boolean)[0] ?? "gh failed";
}
