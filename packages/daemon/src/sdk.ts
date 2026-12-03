/**
 * The one place covey loads the Agent SDK, and so the one place that decides
 * which `claude` every session on this machine runs.
 *
 * Every other module imports `query` from here rather than from the package.
 * The wrapper sets `pathToClaudeCodeExecutable` on every query, so no call
 * site can forget it and run something else. The SDK's own platform binaries
 * are not installed, so a query without the option would fail anyway.
 *
 * The `claude` is found again for every query (`resolveClaude`), from the
 * setting and the PATH. So a pick on the control panel, a `claude update`
 * and a `claude` installed after the daemon started all reach the next
 * session with no restart.
 *
 * A machine with no `claude` gets a query that fails with `NO_CLAUDE` when it
 * is read. It does not throw at the call, because a session reports a
 * failure from its stream: the turn ends with one sentence that names the
 * installer, and not with a stack trace.
 */
import { query as sdkQuery, type Query } from "@anthropic-ai/claude-agent-sdk";
import { NoClaudeError, resolveClaude } from "./claudeBinary.js";
import { claudePathSetting } from "./config.js";

/** The `claude` the next query runs, or null with the reason. */
export function currentClaude() {
  return resolveClaude(claudePathSetting());
}

/** The SDK's `query`, with this machine's `claude` bound to it. */
export const query: typeof sdkQuery = (args) => {
  const { path, reason } = currentClaude();
  if (!path) return refused(new NoClaudeError(reason));
  return sdkQuery({ ...args, options: { ...args.options, pathToClaudeCodeExecutable: path } });
};

/**
 * A query that fails when it is read. Every method rejects with the same
 * error, and each rejection is marked as handled, because a caller such as
 * `close()` never awaits the answer.
 */
function refused(err: Error): Query {
  const stream = (async function* () { throw err; })();
  return new Proxy(stream, {
    get(target, key) {
      // Not a thenable: `await query(...)` must not wait for ever.
      if (key === "then") return undefined;
      if (key in target) {
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      }
      return () => {
        const p = Promise.reject(err);
        p.catch(() => {});
        return p;
      };
    },
  }) as unknown as Query;
}
