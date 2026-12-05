/**
 * A small schema for the answer of a forge verb (#251, step 2).
 *
 * A verb is a command that prints JSON. Covey does not trust that JSON: every
 * answer goes through one `Schema` before any decision reads it. A wrong
 * answer fails with the path of the field that is wrong, and never becomes a
 * default. The watch must not get empty facts that look like "no checks and
 * no reviews".
 *
 * `shape<T>` takes one schema for every key of `T`, so the compiler refuses a
 * schema that forgets a field of a `Forge` type. A field that the answer holds
 * and the schema does not name is cut off: a command may print more than
 * covey reads, and covey never passes the rest on.
 */

/** The result of one check: the value cut down to the schema, or the first thing that is wrong. */
export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

export interface Schema<T> {
  readonly check: (v: unknown, path: string) => Checked<T>;
  /** Present on a field that may be absent from the answer. */
  readonly optional?: true;
}

const fail = (path: string, want: string, v: unknown): Checked<never> => ({ ok: false, error: `${path}: expected ${want}, got ${describe(v)}` });

/** A value as a few words, for the message. */
function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "string") return `the string ${JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v)}`;
  if (typeof v === "object") return "an object";
  if (v === undefined) return "nothing";
  return `the ${typeof v} ${String(v)}`;
}

const primitive = <T>(want: string, ok: (v: unknown) => boolean): Schema<T> => ({
  check: (v, path) => (ok(v) ? { ok: true, value: v as T } : fail(path, want, v)),
});

export const str: Schema<string> = primitive("a string", (v) => typeof v === "string");
export const num: Schema<number> = primitive("a number", (v) => typeof v === "number" && Number.isFinite(v));
export const int: Schema<number> = primitive("a whole number", (v) => typeof v === "number" && Number.isInteger(v));
export const bool: Schema<boolean> = primitive("true or false", (v) => typeof v === "boolean");

/** One of these strings, and no other. */
export function lit<T extends string>(...values: T[]): Schema<T> {
  return { check: (v, path) => (typeof v === "string" && (values as string[]).includes(v) ? { ok: true, value: v as T } : fail(path, `one of ${values.map((x) => JSON.stringify(x)).join(", ")}`, v)) };
}

/** The value, or null. */
export function nullable<T>(inner: Schema<T>): Schema<T | null> {
  return { check: (v, path) => (v === null ? { ok: true, value: null } : inner.check(v, path)) };
}

/** A field that may be left out. Null counts as left out. */
export function opt<T>(inner: Schema<T>): Schema<T | undefined> {
  return { optional: true, check: (v, path) => (v === undefined || v === null ? { ok: true, value: undefined } : inner.check(v, path)) };
}

export function list<T>(inner: Schema<T>): Schema<T[]> {
  return {
    check: (v, path) => {
      if (!Array.isArray(v)) return fail(path, "a list", v);
      const out: T[] = [];
      for (let i = 0; i < v.length; i++) {
        const r = inner.check(v[i], `${path}[${i}]`);
        if (!r.ok) return r;
        out.push(r.value);
      }
      return { ok: true, value: out };
    },
  };
}

/** An object with one schema for each key of `T`. Keys the schema does not name are dropped. */
export function shape<T extends object>(fields: { [K in keyof T]-?: Schema<T[K]> }): Schema<T> {
  return {
    check: (v, path) => {
      if (v === null || typeof v !== "object" || Array.isArray(v)) return fail(path, "an object", v);
      const out: Record<string, unknown> = {};
      for (const [key, schema] of Object.entries(fields) as [string, Schema<unknown>][]) {
        const at = (v as Record<string, unknown>)[key];
        if (at === undefined && !schema.optional) return { ok: false, error: `${path}.${key}: the field is missing` };
        const r = schema.check(at, `${path}.${key}`);
        if (!r.ok) return r;
        if (r.value !== undefined) out[key] = r.value;
      }
      return { ok: true, value: out as T };
    },
  };
}

/** Parse the text a command printed, and check it. The error says which of the two went wrong. */
export function checkAnswer<T>(schema: Schema<T>, text: string): Checked<T> {
  let json: unknown;
  try { json = JSON.parse(text); } catch (e) {
    const head = text.trim().slice(0, 80);
    return { ok: false, error: `the answer is not JSON (${e instanceof Error ? e.message : String(e)})${head ? `; it starts: ${head}` : "; it is empty"}` };
  }
  return schema.check(json, "answer");
}
