/**
 * Reference forms (#277): the one finder every client reads.
 *
 * A form is a prefix and a shape, and a scan is string work: find the prefix,
 * count the digits after it, look at the character on each side. No pattern
 * from a person runs over a transcript, so none can freeze a client.
 *
 * Pure, and it imports no node module: the page and the phone load it too.
 */
import type { ExtensionScope, ExtensionSummary, ForgeLinks, ReferenceForm } from "@covey/protocol";
import { fleetKey } from "./fleets.js";

/** Most digits a reference holds. */
export const MAX_REFERENCE_DIGITS = 9;

/** Most digits of `#N` and `!N`: five, so a colour such as `#123456` stays text. */
export const MAX_FORGE_DIGITS = 5;

/**
 * A form as the finder reads it. An extension's form is a `ReferenceForm`; a
 * form of the project's forge (#282) also says which of its two links it is,
 * and takes fewer digits.
 */
export interface LinkForm extends ReferenceForm {
  /** `issue` for `#N` and `change` for `!N`. Absent on an extension's form. */
  forge?: "issue" | "change";
  /** Most digits; `MAX_REFERENCE_DIGITS` when absent. */
  maxDigits?: number;
}

/**
 * The forms of a project's forge (#282): `#N` when it gives an issue address,
 * and `!N` when it gives a change address. None when it gives none, so `#N` in
 * a project of the local forge stays text and never opens GitHub.
 */
export function forgeForms(links: ForgeLinks | undefined): LinkForm[] {
  const out: LinkForm[] = [];
  if (links?.issue) out.push({ prefix: "#", then: "digits", url: links.issue, forge: "issue", maxDigits: MAX_FORGE_DIGITS });
  if (links?.change) out.push({ prefix: "!", then: "digits", url: links.change, forge: "change", maxDigits: MAX_FORGE_DIGITS });
  return out;
}

export interface ReferenceHit {
  /** Offsets into the text that was scanned. */
  start: number;
  end: number;
  /** The token as written, which is the label. */
  text: string;
  /** The address it opens. */
  url: string;
  /** Set for a hit of the forge's own forms (#282): which link it is, and its number. */
  forge?: "issue" | "change";
  number?: number;
}

/** A character that means a token is the tail of a longer word, a path, an address or an HTML entity such as `&#39;`. */
function joinsWord(c: string): boolean {
  return (c >= "0" && c <= "9") || (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_" || c === "-" || c === "/" || c === "." || c === "@" || c === "%" || c === "~" || c === "&";
}

const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";

/** Every reference of `forms` in one piece of text, in order and never overlapping. */
export function findReferences(text: string, forms: readonly LinkForm[]): ReferenceHit[] {
  const hits: ReferenceHit[] = [];
  for (const form of forms) {
    if (!form.prefix || !form.url.includes("{n}")) continue;
    const max = form.maxDigits ?? MAX_REFERENCE_DIGITS;
    let from = 0;
    for (;;) {
      const start = text.indexOf(form.prefix, from);
      if (start < 0) break;
      from = start + 1;
      if (start > 0 && joinsWord(text[start - 1]!)) continue;
      let end = start + form.prefix.length;
      const digitsAt = end;
      while (end < text.length && isDigit(text[end]) && end - digitsAt <= max) end++;
      const count = end - digitsAt;
      if (count === 0 || count > max) continue;
      const next = text[end];
      // A letter, a digit or `_` or `-` after it means a longer word. `.` and
      // the like end a sentence and are fine.
      if (next !== undefined && (isDigit(next) || (next >= "A" && next <= "Z") || (next >= "a" && next <= "z") || next === "_" || next === "-")) continue;
      // `ABC-1.5` and `ABC-1.json` are one word to a reader: a dot that a letter, a digit, `_` or `-` follows does not end the token.
      if (next === ".") {
        const after = text[end + 1];
        if (after !== undefined && (isDigit(after) || (after >= "A" && after <= "Z") || (after >= "a" && after <= "z") || after === "_" || after === "-")) continue;
      }
      // A cutter ended this line (#276): the digits may be the start of more.
      if (next === "…" || text.startsWith("...", end)) continue;
      const digits = text.slice(digitsAt, end);
      hits.push({ start, end, text: text.slice(start, end), url: form.url.split("{n}").join(digits), ...(form.forge ? { forge: form.forge, number: Number(digits) } : {}) });
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: ReferenceHit[] = [];
  for (const h of hits) if (!out.length || h.start >= out[out.length - 1]!.end) out.push(h);
  return out;
}

/** Whether an extension of `scope` reaches a project on a machine of `fleet`: the daemon's `scopeReaches`, for a client. */
function reaches(scope: ExtensionScope, ctx: { fleet: string; pool: string | null }): boolean {
  if (scope.kind === "covey") return true;
  if (scope.kind === "fleet") return fleetKey(scope.fleet) === fleetKey(ctx.fleet);
  return ctx.pool !== null && scope.pool === ctx.pool;
}

/**
 * The forms a thread's conversation reads: those of the approved extensions of
 * its machine that reach its project. An extension that is not approved, or
 * whose files changed, gives nothing, as it gives a session nothing.
 */
export function referenceForms(extensions: readonly ExtensionSummary[] | undefined, ctx: { fleet: string; pool: string | null }): ReferenceForm[] {
  const out: ReferenceForm[] = [];
  for (const e of extensions ?? []) {
    if (e.state !== "approved" || !e.references?.length || !reaches(e.scope, ctx)) continue;
    for (const f of e.references) if (!out.some((x) => x.prefix === f.prefix)) out.push(f);
  }
  return out;
}
