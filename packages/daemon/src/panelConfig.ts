/**
 * Panels (#249): read and check, and nothing else. Pure.
 *
 * A panel is a command in the manifest of an extension, with an `id`, a `run`
 * argument list, an `every` interval and a `place`. It prints one JSON object:
 * rows of text, meters, status dots and links. The file is the reader's and is
 * trusted for nothing: every field of the manifest and every field of every
 * row is checked, and a wrong one is refused by name, never defaulted. An
 * answer with one wrong row is no answer, so the panel never shows half of one.
 */
import { PANEL_PLACES, PANEL_TONES, type EventLink, type PanelAnswer, type PanelPlace, type PanelRow } from "@covey/protocol";
import { durationMs, SOURCE_DEFAULT_TIMEOUT_MS, SOURCE_MAX_EVERY_MS, SOURCE_MAX_TIMEOUT_MS, SOURCE_MIN_EVERY_MS } from "./sourceConfig.js";

export const PANEL_MAX_ROWS = 50;
export const PANEL_MAX_TEXT = 500;
export const PANEL_MAX_OUTPUT_BYTES = 256 * 1024;
/** What a panel may ask of the journal. */
export const PANEL_MAX_EVENTS = 50;
export const PANEL_MAX_EVENT_KINDS = 10;

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

/**
 * The control characters of C0, DEL and C1. The TUI writes a row to the
 * terminal as it is, so a newline paints over the next row and an escape is a
 * command to the terminal: move the cursor, or write the reader's clipboard.
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

/** What a panel reads from the journal of this machine: the newest events of these kinds. */
export interface PanelReads { kinds: string[]; limit: number }

/** One panel of a manifest. */
export interface PanelDef {
  id: string;
  title: string;
  place: PanelPlace;
  run: string[];
  every: string;
  everyMs: number;
  timeoutMs: number;
  /** The events its command is given on stdin, when it asks for any. */
  reads: PanelReads | null;
}

/** The `panels` key of a manifest, or what is wrong with it. Every `./` path must be a file the hash covers. */
export function readPanels(raw: unknown, files: Map<string, Buffer>): PanelDef[] | { error: string } {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return { error: `"panels" in the manifest must be a list of panels` };
  const out: PanelDef[] = [];
  for (const p of raw) {
    const o = p as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "a panel is one object" };
    if (typeof o.id !== "string" || !ID.test(o.id)) return { error: `a panel needs an "id" of lowercase letters, digits, dots, dashes and underscores, not ${JSON.stringify(o.id)}` };
    const id = o.id;
    if (out.some((x) => x.id === id)) return { error: `the panel ${id} is written twice` };
    const bad = Object.keys(o).find((k) => !["id", "title", "place", "run", "every", "timeout", "events"].includes(k));
    if (bad) return { error: `"${bad}" of the panel ${id} is not a field; the fields are id, title, place, run, every, timeout and events` };
    if (o.title !== undefined && (typeof o.title !== "string" || !o.title.trim() || o.title.length > 80 || CONTROL.test(o.title))) return { error: `"title" of the panel ${id} is a short string of plain text` };
    if (typeof o.place !== "string" || !(PANEL_PLACES as readonly string[]).includes(o.place)) return { error: `"place" of the panel ${id} is one of ${PANEL_PLACES.join(", ")}, not ${JSON.stringify(o.place)}` };
    const run = o.run;
    if (!Array.isArray(run) || run.length === 0 || run.some((a) => typeof a !== "string" || a.includes("\0"))) return { error: `the "run" of the panel ${id} must be a list of strings: the program, then its arguments` };
    for (const a of run as string[]) if (a.startsWith("./") && !files.has(a.slice(2))) return { error: `the "run" of the panel ${id} names ${a}, and the extension holds no such file` };
    const everyMs = durationMs(o.every);
    if (everyMs === null || everyMs < SOURCE_MIN_EVERY_MS || everyMs > SOURCE_MAX_EVERY_MS) return { error: `"every" of the panel ${id} is a time like 5m or 2h, from 1m to 24h` };
    let timeoutMs = SOURCE_DEFAULT_TIMEOUT_MS;
    if (o.timeout !== undefined) {
      const t = durationMs(o.timeout);
      if (t === null || t < 1000 || t > SOURCE_MAX_TIMEOUT_MS) return { error: `"timeout" of the panel ${id} is a time like 30s or 2m, from 1s to ${SOURCE_MAX_TIMEOUT_MS / 60_000}m` };
      timeoutMs = t;
    }
    const reads = readReads(id, o.events);
    if (reads && "error" in reads) return reads;
    out.push({ id, title: (o.title as string | undefined)?.trim() ?? id, place: o.place as PanelPlace, run: run as string[], every: o.every as string, everyMs, timeoutMs, reads });
  }
  return out;
}

function readReads(id: string, raw: unknown): PanelReads | null | { error: string } {
  if (raw === undefined) return null;
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: `"events" of the panel ${id} is one object: {"kinds": [...], "limit": 5}` };
  const bad = Object.keys(o).find((k) => k !== "kinds" && k !== "limit");
  if (bad) return { error: `"events.${bad}" of the panel ${id} is not a field; the fields are kinds and limit` };
  const kinds = o.kinds;
  if (!Array.isArray(kinds) || kinds.length === 0 || kinds.length > PANEL_MAX_EVENT_KINDS || kinds.some((k) => typeof k !== "string" || !k)) return { error: `"events.kinds" of the panel ${id} is a list of 1 to ${PANEL_MAX_EVENT_KINDS} event kinds` };
  const limit = o.limit ?? 5;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PANEL_MAX_EVENTS) return { error: `"events.limit" of the panel ${id} is a whole number from 1 to ${PANEL_MAX_EVENTS}` };
  return { kinds: [...new Set(kinds as string[])], limit };
}

/** What is wrong with a string a panel prints, or null. */
function controlIn(at: string, k: string, v: string): { error: string } | null {
  const c = CONTROL.exec(v)?.[0];
  return c === undefined ? null : { error: `${at}: "${k}" holds the control character U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}; a row is one line of plain text` };
}

const text = (at: string, k: string, v: unknown, required: boolean): string | undefined | { error: string } => {
  if (v === undefined) return required ? { error: `${at}: "${k}" is missing` } : undefined;
  if (typeof v !== "string" || (required && !v) || v.length > PANEL_MAX_TEXT) return { error: `${at}: "${k}" is a string of ${required ? "1" : "0"} to ${PANEL_MAX_TEXT} characters` };
  return controlIn(at, k, v) ?? v;
};

function readLink(at: string, l: unknown): EventLink | { error: string } {
  const o = l as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: `${at}: a link is one object {kind, label, url}` };
  const bad = Object.keys(o).find((k) => !["kind", "label", "url"].includes(k));
  if (bad) return { error: `${at}: "${bad}" is not a field of a link; the fields are kind, label and url` };
  if (typeof o.kind !== "string" || !["pull", "issue", "thread", "ticket", "other"].includes(o.kind)) return { error: `${at}: "kind" of a link is one of pull, issue, thread, ticket, other` };
  if (typeof o.label !== "string" || !o.label || o.label.length > 200) return { error: `${at}: "label" of a link is a short string` };
  const ctl = controlIn(at, "label", o.label);
  if (ctl) return ctl;
  if (typeof o.url !== "string" || !/^https?:\/\/\S+$/u.test(o.url) || CONTROL.test(o.url) || o.url.length > 2000) return { error: `${at}: "url" of a link is an http or https address` };
  return { kind: o.kind as EventLink["kind"], label: o.label, url: o.url };
}

const FIELDS: Record<string, string[]> = {
  text: ["kind", "label", "text", "link"],
  meter: ["kind", "label", "value", "max", "text"],
  status: ["kind", "label", "text", "tone"],
  link: ["kind", "link"],
};

/** One row, or the sentence that says which field is wrong. */
export function readPanelRow(i: number, raw: unknown): PanelRow | { error: string } {
  const at = `row ${i}`;
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: `${at} is not an object` };
  const kind = o.kind;
  if (typeof kind !== "string" || !(kind in FIELDS)) return { error: `${at}: "kind" is one of text, meter, status, link, not ${JSON.stringify(kind)}` };
  const bad = Object.keys(o).find((k) => !FIELDS[kind]!.includes(k));
  if (bad) return { error: `${at}: "${bad}" is not a field of a ${kind} row; the fields are ${FIELDS[kind]!.join(", ")}` };
  const label = text(at, "label", o.label, false);
  if (typeof label === "object") return label;
  const lab = label === undefined ? {} : { label };
  if (kind === "link") {
    const l = readLink(at, o.link);
    return "error" in l ? l : { kind: "link", link: l };
  }
  if (kind === "meter") {
    const max = o.max === undefined ? 100 : o.max;
    if (typeof o.value !== "number" || !Number.isFinite(o.value) || o.value < 0) return { error: `${at}: "value" of a meter is a number from 0` };
    if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) return { error: `${at}: "max" of a meter is a number above 0` };
    const t = text(at, "text", o.text, false);
    if (typeof t === "object") return t;
    return { kind: "meter", ...lab, value: Math.min(o.value, max), max, ...(t === undefined ? {} : { text: t }) };
  }
  const t = text(at, "text", o.text, true);
  if (typeof t === "object") return t;
  if (kind === "status") {
    if (typeof o.tone !== "string" || !(PANEL_TONES as readonly string[]).includes(o.tone)) return { error: `${at}: "tone" of a status row is one of ${PANEL_TONES.join(", ")}` };
    return { kind: "status", ...lab, text: t as string, tone: o.tone as (typeof PANEL_TONES)[number] };
  }
  if (o.link === undefined) return { kind: "text", ...lab, text: t as string };
  const l = readLink(at, o.link);
  return "error" in l ? l : { kind: "text", ...lab, text: t as string, link: l };
}

/** What a panel printed, or the one sentence that says what is wrong. Nothing is taken from a wrong answer. */
export function readPanelOutput(stdout: string): PanelAnswer | { error: string } {
  let j: unknown;
  try { j = JSON.parse(stdout); } catch (e) { return { error: `its output is not JSON: ${e instanceof Error ? e.message : String(e)}` }; }
  const o = j as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: `its output must be one JSON object: {"rows": [...]}` };
  const bad = Object.keys(o).find((k) => k !== "title" && k !== "rows");
  if (bad) return { error: `"${bad}" is not a field of the output; the fields are title and rows` };
  if (!Array.isArray(o.rows)) return { error: `"rows" of the output must be a list of rows` };
  if (o.rows.length > PANEL_MAX_ROWS) return { error: `it printed ${o.rows.length} rows, and a panel shows ${PANEL_MAX_ROWS} at most` };
  const title = text("the output", "title", o.title, false);
  if (typeof title === "object") return title;
  const rows: PanelRow[] = [];
  for (const [i, raw] of o.rows.entries()) {
    const r = readPanelRow(i, raw);
    if ("error" in r) return r;
    rows.push(r);
  }
  return { ...(title === undefined ? {} : { title }), rows };
}
