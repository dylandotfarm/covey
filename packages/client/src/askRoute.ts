/**
 * The one line a client paints under a request of a spawned thread (#54).
 *
 * `null` when the request asks the reader directly. The words live here so the
 * terminal and the page cannot say different things about one request.
 */
import type { AskRoute } from "@covey/protocol";

export function askRouteLabel(route: AskRoute | undefined, supervisorTitle?: string): string | null {
  if (!route) return null;
  const who = (supervisorTitle ? `"${supervisorTitle}"` : "the thread that spawned this one") + (route.machineName ? ` on ${route.machineName}` : "");
  if (route.state !== "supervisor") return `escalated to you: ${route.reason ?? "its supervisor is gone"}`;
  // A supervisor on another machine (#306) that has not taken the request yet:
  // say so, because a laptop asleep is the ordinary case and the reader may
  // want to answer here.
  if (route.machineId && !route.deliveredAt) return `waits for ${who}, which does not answer${route.away ? ` (${route.away})` : ""}; you can answer it here`;
  return `sent to ${who}; you can still answer it here`;
}
