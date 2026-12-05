/**
 * Sources (#248, step 5): read and check, and nothing else. Pure.
 *
 * A source is a command in the manifest of an extension, with an `id`, a `run`
 * argument list and an `every` interval. It prints a JSON array of events.
 * The file is the reader's and is trusted for nothing: every field of the
 * manifest and every field of every event is checked, and a wrong one is
 * refused by name, never defaulted. A run whose output has one wrong event
 * makes no event at all, so nothing is half taken.
 */
import type { EventLink } from "@covey/protocol";

/** How often a source may run: a minute at the shortest, a day at the longest. */
export const SOURCE_MIN_EVERY_MS = 60_000;
export const SOURCE_MAX_EVERY_MS = 24 * 3_600_000;
/** The time limit of one run, when the manifest gives none, and the most it may give. */
export const SOURCE_DEFAULT_TIMEOUT_MS = 30_000;
export const SOURCE_MAX_TIMEOUT_MS = 10 * 60_000;
/** What one run may print. */
export const SOURCE_MAX_EVENTS = 1000;
export const SOURCE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const SOURCE_MAX_EVENT_BYTES = 256 * 1024;

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const KIND = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(\.[A-Za-z0-9][A-Za-z0-9_-]{0,63})*$/u;
/** The first words of covey's own kinds: a source kind never begins with one, so a typo in a covey kind stays an error. */
const COVEY_PREFIXES = ["pr", "review", "watch", "issue", "timer", "limit", "thread"];

/** One source of a manifest. */
export interface SourceDef {
  id: string;
  run: string[];
  every: string;
  everyMs: number;
  timeoutMs: number;
  /** The first run records its keys and emits nothing, unless this is set. */
  backfill: boolean;
}

/** `5m`, `2h`, `90s` as milliseconds, or null. */
export function durationMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d+)([smh])$/u.exec(v);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "h" ? 3_600_000 : m[2] === "m" ? 60_000 : 1000);
}

/** True for `<extension>.<kind>`: a kind a source prints, which a rule may name. */
export function isSourceKind(k: unknown): k is string {
  if (typeof k !== "string" || !k.includes(".") || !KIND.test(k)) return false;
  return !COVEY_PREFIXES.includes(k.split(".")[0]!);
}

/** The `sources` key of a manifest, or what is wrong with it. Every `./` path must be a file the hash covers. */
export function readSources(raw: unknown, files: Map<string, Buffer>): SourceDef[] | { error: string } {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return { error: `"sources" in the manifest must be a list of sources` };
  const out: SourceDef[] = [];
  for (const s of raw) {
    const o = s as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "a source is one object" };
    if (typeof o.id !== "string" || !ID.test(o.id)) return { error: `a source needs an "id" of lowercase letters, digits, dots, dashes and underscores, not ${JSON.stringify(o.id)}` };
    const id = o.id;
    if (out.some((x) => x.id === id)) return { error: `the source ${id} is written twice` };
    const bad = Object.keys(o).find((k) => !["id", "run", "every", "backfill", "timeout"].includes(k));
    if (bad) return { error: `"${bad}" of the source ${id} is not a field; the fields are id, run, every, backfill and timeout` };
    const run = o.run;
    if (!Array.isArray(run) || run.length === 0 || run.some((a) => typeof a !== "string" || a.includes("\0"))) return { error: `the "run" of the source ${id} must be a list of strings: the program, then its arguments` };
    for (const a of run as string[]) if (a.startsWith("./") && !files.has(a.slice(2))) return { error: `the "run" of the source ${id} names ${a}, and the extension holds no such file` };
    const everyMs = durationMs(o.every);
    if (everyMs === null || everyMs < SOURCE_MIN_EVERY_MS || everyMs > SOURCE_MAX_EVERY_MS) return { error: `"every" of the source ${id} is a time like 5m or 2h, from 1m to 24h` };
    if (o.backfill !== undefined && typeof o.backfill !== "boolean") return { error: `"backfill" of the source ${id} is true or false` };
    let timeoutMs = SOURCE_DEFAULT_TIMEOUT_MS;
    if (o.timeout !== undefined) {
      const t = durationMs(o.timeout);
      if (t === null || t < 1000 || t > SOURCE_MAX_TIMEOUT_MS) return { error: `"timeout" of the source ${id} is a time like 30s or 2m, from 1s to ${SOURCE_MAX_TIMEOUT_MS / 60_000}m` };
      timeoutMs = t;
    }
    out.push({ id, run: run as string[], every: o.every as string, everyMs, timeoutMs, backfill: o.backfill === true });
  }
  return out;
}

/** An event as a source printed it, checked. `kind` is not yet prefixed. */
export interface PrintedEvent { kind: string; key: string; links: EventLink[]; data: Record<string, unknown> }

const LINK_KINDS = ["pull", "issue", "thread", "ticket", "other"];

function readLink(at: string, l: unknown): EventLink | string {
  const o = l as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return `${at}: a link is one object {kind, label, url}`;
  const bad = Object.keys(o).find((k) => !["kind", "label", "url"].includes(k));
  if (bad) return `${at}: "${bad}" is not a field of a link; the fields are kind, label and url`;
  if (typeof o.kind !== "string" || !LINK_KINDS.includes(o.kind)) return `${at}: "kind" of a link is one of ${LINK_KINDS.join(", ")}`;
  if (typeof o.label !== "string" || !o.label || o.label.length > 200) return `${at}: "label" of a link is a short string`;
  if (typeof o.url !== "string" || !/^https?:\/\/\S+$/u.test(o.url) || o.url.length > 2000) return `${at}: "url" of a link is an http or https address`;
  return { kind: o.kind as EventLink["kind"], label: o.label, url: o.url };
}

/** One printed event, or the sentence that says which field is wrong. */
export function readPrintedEvent(i: number, raw: unknown): PrintedEvent | string {
  const at = `event ${i}`;
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return `${at} is not an object`;
  const bad = Object.keys(o).find((k) => !["kind", "key", "links", "data"].includes(k));
  if (bad) return `${at}: "${bad}" is not a field of an event; the fields are kind, key, links and data`;
  if (typeof o.kind !== "string" || !KIND.test(o.kind)) return `${at}: "kind" is a name like assigned or ticket.new, not ${JSON.stringify(o.kind)}`;
  if (typeof o.key !== "string" || !o.key || o.key.length > 512 || o.key.includes("\0")) return `${at}: "key" is a string of 1 to 512 characters that is the same for the same thing on every run`;
  const links: EventLink[] = [];
  if (o.links !== undefined) {
    if (!Array.isArray(o.links) || o.links.length > 20) return `${at}: "links" is a list of at most 20 links`;
    for (const l of o.links) {
      const r = readLink(`${at}: links`, l);
      if (typeof r === "string") return r;
      links.push(r);
    }
  }
  if (o.data !== undefined && (!o.data || typeof o.data !== "object" || Array.isArray(o.data))) return `${at}: "data" is one object`;
  const data = (o.data ?? {}) as Record<string, unknown>;
  if (JSON.stringify(data).length > SOURCE_MAX_EVENT_BYTES) return `${at}: "data" is more than ${SOURCE_MAX_EVENT_BYTES} bytes`;
  return { kind: o.kind, key: o.key, links, data };
}

/** What a source printed, as events; or the one sentence that says what is wrong. Nothing is taken from a run with a wrong event. */
export function readSourceOutput(stdout: string): PrintedEvent[] | { error: string } {
  let j: unknown;
  try { j = JSON.parse(stdout); } catch (e) { return { error: `its output is not JSON: ${e instanceof Error ? e.message : String(e)}` }; }
  if (!Array.isArray(j)) return { error: "its output must be a JSON array of events" };
  if (j.length > SOURCE_MAX_EVENTS) return { error: `it printed ${j.length} events, and covey takes ${SOURCE_MAX_EVENTS} at most from one run` };
  const out: PrintedEvent[] = [];
  for (const [i, raw] of j.entries()) {
    const r = readPrintedEvent(i, raw);
    if (typeof r === "string") return { error: r };
    out.push(r);
  }
  return out;
}
