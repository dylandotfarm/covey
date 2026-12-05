/**
 * The one line a client paints under a request of a spawned thread (#54).
 *
 * `null` when the request asks the reader directly. The words live here so the
 * terminal and the page cannot say different things about one request.
 */
import type { AskRoute } from "@covey/protocol";

export function askRouteLabel(route: AskRoute | undefined, supervisorTitle?: string): string | null {
  if (!route) return null;
  const who = supervisorTitle ? `"${supervisorTitle}"` : "the thread that spawned this one";
  return route.state === "supervisor"
    ? `sent to ${who}; you can still answer it here`
    : `escalated to you: ${route.reason ?? "its supervisor did not answer"}`;
}
