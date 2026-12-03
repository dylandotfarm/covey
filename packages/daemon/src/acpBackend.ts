import type { spawn } from "node:child_process";
import type { AgentBackend, AgentCapabilities } from "./agentSession.js";
import { acpAgent, findAgentBinary, type AcpAgentSpec } from "./acpAgents.js";
import { AcpSession } from "./acpSession.js";
import type { Db } from "./db.js";

/**
 * What covey can ask of an agent over ACP (#250).
 *
 * `resume` is true because covey keeps the agent's own session id in the
 * thread's transcript row and asks the agent to load it; an agent that cannot
 * load a session starts a new one and the session says so. The rest are
 * Claude Code's own machinery: ACP v1 reports no token counts, takes no
 * plugin, lists models per session rather than per machine, has no background
 * tasks, and every agent keeps its own credentials and its own limits.
 */
export const ACP_CAPABILITIES: AgentCapabilities = {
  resume: true,
  usage: false,
  plugins: false,
  models: false,
  backgroundTasks: false,
  credentials: false,
  usageLimit: false,
};

/** The row an ACP thread keeps in `transcripts`: the agent's session id. */
interface SessionRecord { type: "acp-session"; agent: string; acpSessionId: string }

/** How a backend finds the binary and starts it. A test hands in both. */
export interface AcpBackendOptions {
  find?: (command: string) => string | null;
  spawn?: typeof spawn;
  /** Use this spec in place of the one `acpAgents.ts` knows, for a test. */
  spec?: AcpAgentSpec;
  /** A shorter wait for an unanswered cancel, for a test. */
  cancelGraceMs?: number;
}

/**
 * The backend for one ACP agent. The binary is looked for again at every
 * session, so an agent installed after the daemon started is found at once.
 */
export function acpBackend(db: Db, agentId: string, opts: AcpBackendOptions = {}): AgentBackend {
  const spec = opts.spec ?? acpAgent(agentId);
  const find = opts.find ?? ((c: string) => findAgentBinary(c));
  return {
    name: spec?.name ?? agentId,
    capabilities: ACP_CAPABILITIES,
    create: (params, sink) => {
      const saved = (db.loadTranscript(params.threadId, params.sessionId, "") ?? [])
        .filter((e): e is Record<string, unknown> & SessionRecord => e.type === "acp-session" && e.agent === agentId)
        .at(-1)?.acpSessionId ?? null;
      return new AcpSession(params, sink, {
        name: spec?.name ?? agentId,
        command: spec?.command ?? agentId,
        binary: spec ? find(spec.command) : null,
        args: spec?.args ?? [],
        ...(spec?.modelEnv ? { modelEnv: spec.modelEnv } : {}),
        savedSessionId: params.resume ? saved : null,
        saveSessionId: (id) => {
          if (id === saved) return;
          const record: SessionRecord = { type: "acp-session", agent: agentId, acpSessionId: id };
          db.appendTranscript(params.threadId, params.sessionId, "", [{ ...record }]);
        },
        ...(opts.spawn ? { spawn: opts.spawn } : {}),
        ...(opts.cancelGraceMs !== undefined ? { cancelGraceMs: opts.cancelGraceMs } : {}),
      });
    },
  };
}
