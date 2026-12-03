/**
 * What this machine's `claude` is, for `MachineInfo` and for the picker.
 */
import type { ClaudeInstall } from "@covey/protocol";
import { claudeBinaries, testedVersion, versionOf, versionWarning } from "./claudeBinary.js";
import { claudePathSetting } from "./config.js";
import { currentClaude } from "./sdk.js";

/** The `claude` in force, its version, and how it compares with the SDK's. */
export async function claudeInstallInfo(): Promise<ClaudeInstall> {
  const { path, reason } = currentClaude();
  const version = path ? await versionOf(path) : null;
  const tested = testedVersion();
  const warning = versionWarning(version, tested);
  return {
    version,
    path,
    chosen: !!path && path === claudePathSetting(),
    ...(reason ? { reason } : {}),
    tested,
    ...(warning ? { warning } : {}),
  };
}

/** `machine.claudeVersions`: the same, with every `claude` on the machine. */
export async function claudeVersions(): Promise<ClaudeInstall> {
  const [info, found] = await Promise.all([claudeInstallInfo(), claudeBinaries()]);
  return { ...info, found };
}
