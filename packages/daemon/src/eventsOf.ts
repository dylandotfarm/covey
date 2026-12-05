/**
 * From what the watch found to events (#251, step 3). Pure: `news` already
 * decided what happened, and this only gives each finding its one shape and
 * its one kind. A test proves each mapping with no daemon.
 */
import type { CoveyEvent, EventLink, EventRole } from "@covey/protocol";
import type { EventDraft } from "./events.js";
import { draft } from "./events.js";
import type { PullRequestFacts, WatchEvent } from "./integrate/index.js";

/** The pull request, as a link every client paints the same way. */
export function pullLink(pr: Pick<PullRequestFacts, "number" | "url">): EventLink {
  return { kind: "pull", label: `#${pr.number}`, url: pr.url };
}

/** One finding of a poll, as one event. */
export function eventOf(thread: string, role: EventRole, ev: WatchEvent, links: EventLink[]): EventDraft {
  switch (ev.kind) {
    case "checks": return draft("pr.checks", thread, { role, ci: ev.ci, head: ev.head, failed: ev.failed.map((c) => c.name), block: ev.block?.code ?? null }, links);
    case "conflict": return draft("pr.conflict", thread, { role, head: ev.head }, links);
    case "head": return draft("pr.pushed", thread, { role, head: ev.head, was: ev.was }, links);
    case "review": return draft("pr.review", thread, { role, author: ev.review.author, state: ev.review.state, body: ev.review.body, url: ev.review.url }, links);
    case "comment": return draft("pr.comment", thread, { role, author: ev.comment.author, body: ev.comment.body, url: ev.comment.url, path: ev.comment.path, line: ev.comment.line }, links);
    case "merged": return draft("pr.merged", thread, { role, by: ev.by ?? null, method: ev.method ?? null }, links);
    case "closed": return draft("pr.closed", thread, { role }, links);
    case "mergeFailed": return draft("pr.mergeFailed", thread, { role, error: ev.error }, links);
  }
}

/** The kinds of a list of events, for the one line a log keeps. */
export function kindsOf(events: readonly CoveyEvent[]): string {
  return events.map((e) => e.kind).join(",");
}
