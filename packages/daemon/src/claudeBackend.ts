import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import type { AgentBackend, AgentCapabilities, AgentSessionParams } from "./agentSession.js";
import { ClaudeSession, type QueryFactory } from "./claude.js";

export type { QueryFactory } from "./claude.js";
import type { Db } from "./db.js";
import { makeSessionStore } from "./sessionStore.js";

/** Claude Code does everything covey knows how to ask for. */
export const CLAUDE_CAPABILITIES: AgentCapabilities = {
  resume: true,
  usage: true,
  plugins: true,
  models: true,
  backgroundTasks: true,
  credentials: true,
  usageLimit: true,
};

/**
 * The Claude Code backend: one `ClaudeSession` per thread, with its transcript
 * in covey's own database.
 *
 * `spawn` is how a session reaches the SDK. `undefined` selects the SDK's own
 * `query`, which is what a daemon uses; a test hands in a stand-in, so nothing
 * spawns a Claude subprocess.
 */
export function claudeBackend(db: Db, spawn?: QueryFactory): AgentBackend {
  return {
    name: "claude",
    capabilities: CLAUDE_CAPABILITIES,
    create: (params, sink) => new ClaudeSession({ ...params, sessionStore: threadStore(db, params) }, sink, spawn),
  };
}

/**
 * The SDK's session store for one thread. The project key is the thread id, so
 * the key of the transcript does not depend on the directory and a thread can
 * move between machines.
 *
 * Every entry is redacted on the way in, like a timeline item: the transcript
 * is what a resumed session reads back, so a secret left in it would go to the
 * model again on every resume (#126).
 */
function threadStore(db: Db, params: AgentSessionParams): SessionStore {
  const store = makeSessionStore(db);
  const threadId = params.threadId;
  return {
    append: (key: SessionKey, entries: SessionStoreEntry[]) => store.append({ ...key, projectKey: threadId }, params.redact(entries)),
    load: (key: SessionKey) => store.load({ ...key, projectKey: threadId }),
    listSessions: (_: string) => store.listSessions!(threadId),
  };
}
