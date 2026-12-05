/**
 * Reference forms (#277): read and check, and nothing else. Pure.
 *
 * A form is a prefix and a shape in the manifest of an extension:
 * `{"prefix": "ABC-", "then": "digits", "url": "https://acme.example/browse/ABC-{n}"}`.
 * It is never a pattern, so no text from a person runs over a transcript.
 * The file is trusted for nothing, and a wrong field is refused by name.
 */
import type { ReferenceForm } from "@covey/protocol";

export const MAX_REFERENCE_FORMS = 20;
export const MAX_REFERENCE_PREFIX = 32;
export const MAX_REFERENCE_URL = 500;

/** A prefix starts with a letter and holds letters, digits, `_` and `-`. */
function prefixError(prefix: string): string | null {
  if (prefix.length === 0 || prefix.length > MAX_REFERENCE_PREFIX) return `a prefix is 1 to ${MAX_REFERENCE_PREFIX} characters`;
  for (let i = 0; i < prefix.length; i++) {
    const c = prefix.charCodeAt(i);
    const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    const other = (c >= 48 && c <= 57) || c === 95 || c === 45;
    if (!(letter || (i > 0 && other))) return "a prefix starts with a letter and holds letters, digits, _ and -";
  }
  return null;
}

/** The `references` key of a manifest, or what is wrong with it. */
export function readReferences(raw: unknown): ReferenceForm[] | { error: string } {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return { error: `"references" in the manifest must be a list of forms` };
  if (raw.length > MAX_REFERENCE_FORMS) return { error: `"references" holds at most ${MAX_REFERENCE_FORMS} forms` };
  const out: ReferenceForm[] = [];
  for (const f of raw) {
    const o = f as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "a reference form is one object" };
    const bad = Object.keys(o).find((k) => !["prefix", "then", "url"].includes(k));
    if (bad) return { error: `"${bad}" of a reference form is not a field; the fields are prefix, then and url` };
    if (typeof o.prefix !== "string") return { error: `a reference form needs a "prefix" string` };
    const why = prefixError(o.prefix);
    if (why) return { error: `the prefix ${JSON.stringify(o.prefix)}: ${why}` };
    if (out.some((x) => x.prefix === o.prefix)) return { error: `the prefix ${o.prefix} is written twice` };
    if (o.then !== "digits") return { error: `"then" of the form ${o.prefix} is "digits", the one shape this covey reads, not ${JSON.stringify(o.then)}` };
    if (typeof o.url !== "string" || o.url.length > MAX_REFERENCE_URL || !o.url.includes("{n}")) return { error: `"url" of the form ${o.prefix} is an address of at most ${MAX_REFERENCE_URL} characters with {n} where the digits go` };
    if (!/^https?:\/\//.test(o.url)) return { error: `"url" of the form ${o.prefix} starts with http:// or https://` };
    try { new URL(o.url.split("{n}").join("1")); } catch { return { error: `"url" of the form ${o.prefix} is not an address` }; }
    out.push({ prefix: o.prefix, then: "digits", url: o.url });
  }
  return out;
}
