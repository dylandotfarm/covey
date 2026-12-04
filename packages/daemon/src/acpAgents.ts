import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { AcpAgentInfo } from "@covey/protocol";

/**
 * The agents covey can drive over the Agent Client Protocol (#250).
 *
 * Covey starts the agent the user installed and signed in to, as it does with
 * Claude Code (#245). It ships no agent and holds no agent's credentials: each
 * agent logs in with its own flow, and a key the reader keeps in covey's
 * secrets reaches the agent as an environment variable, like any secret.
 */
export interface AcpAgentSpec {
  id: string;
  name: string;
  /** The binary to find on the PATH. */
  command: string;
  /** The arguments that make the binary speak ACP on stdio. */
  args: string[];
  /**
   * The environment that selects a model, for an agent that reads its model
   * from the environment rather than from an ACP config option. `model` is the
   * id the thread stores, such as `openrouter/qwen/qwen3-coder`.
   */
  modelEnv?: (model: string) => Record<string, string>;
}

/**
 * Goose reads its provider and its model from the environment. A model id
 * with a provider in front, `openrouter/qwen/qwen3-coder`, names both; a bare
 * id names only the model and leaves the provider Goose is configured with.
 */
function gooseModelEnv(model: string): Record<string, string> {
  const slash = model.indexOf("/");
  if (slash <= 0) return { GOOSE_MODEL: model };
  return { GOOSE_PROVIDER: model.slice(0, slash), GOOSE_MODEL: model.slice(slash + 1) };
}

/** Every agent covey knows how to start, in the order a picker shows them. */
export const ACP_AGENTS: readonly AcpAgentSpec[] = [
  { id: "opencode", name: "OpenCode", command: "opencode", args: ["acp"] },
  { id: "goose", name: "Goose", command: "goose", args: ["acp"], modelEnv: gooseModelEnv },
  { id: "gemini", name: "Gemini CLI", command: "gemini", args: ["--experimental-acp"] },
  { id: "qwen", name: "Qwen Code", command: "qwen", args: ["--experimental-acp"] },
  { id: "codex", name: "Codex", command: "codex-acp", args: [] },
];

export function acpAgent(id: string): AcpAgentSpec | null {
  return ACP_AGENTS.find((a) => a.id === id) ?? null;
}

/**
 * The places installers put a binary, after the PATH. The daemon often starts
 * from a service manager whose PATH holds none of them.
 */
function wellKnownDirs(home: string): string[] {
  return [
    join(home, ".local", "bin"),
    join(home, ".opencode", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".npm-global", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

/**
 * The binary for this command: the PATH in order, then the installers'
 * places. Read again for every session with `stat` and no process, so an agent
 * installed after the daemon started is found at the next session.
 */
export function findAgentBinary(command: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const dirs = (env.PATH ?? "").split(delimiter).filter((d) => d && isAbsolute(d));
  for (const dir of [...dirs, ...wellKnownDirs(home)]) {
    const path = join(dir, command);
    if (isExecutable(path)) return path;
  }
  return null;
}

/** What `MachineCapabilities.agents` says about this machine. */
export function acpAgentInfos(find: (command: string) => string | null = (c) => findAgentBinary(c)): AcpAgentInfo[] {
  return ACP_AGENTS.map((a) => ({ id: a.id, name: a.name, installed: find(a.command) !== null }));
}
