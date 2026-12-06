/**
 * The links of a forge (#282): read, check and resolve. Pure.
 *
 * A forge preset may give `forge.links` in its manifest:
 *
 *     "links": {
 *       "issue": "https://{host}/{path}/-/issues/{n}",
 *       "change": "https://{host}/{path}/-/merge_requests/{n}"
 *     }
 *
 * `issue` is the address of `#N`, and `change` is the address of `!N`. A key
 * that is absent means no link, so a forge that gives none (the local forge)
 * leaves `#N` as text. Three placeholders are read:
 *
 *  - `{n}`: the number. Every template holds it.
 *  - `{host}`: the host of the project's repository, as in `github.com`.
 *  - `{path}`: the rest of the repository's identity, as in `owner/repo`.
 *
 * A template with a literal host, and no `{host}`, links only a project on
 * that host. So the built-in GitHub preset, which serves every hosted remote,
 * links `#N` on `github.com` and on no other host.
 */
import type { ForgeLinks } from "@covey/protocol";

export const MAX_LINK_TEMPLATE = 500;

const KEYS = ["issue", "change"] as const;
const PLACEHOLDERS = ["{n}", "{host}", "{path}"];

/** The `forge.links` key of a manifest, or what is wrong with it. */
export function readForgeLinks(raw: unknown): ForgeLinks | { error: string } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `"forge.links" must hold one object, with "issue" and "change" addresses` };
  const o = raw as Record<string, unknown>;
  const bad = Object.keys(o).find((k) => !(KEYS as readonly string[]).includes(k));
  if (bad) return { error: `"${bad}" of "forge.links" is not a field; the fields are issue (the address of #N) and change (the address of !N)` };
  const out: ForgeLinks = {};
  for (const k of KEYS) {
    const t = o[k];
    if (t === undefined) continue;
    const why = templateError(t);
    if (why) return { error: `"forge.links.${k}": ${why}` };
    out[k] = t as string;
  }
  return out;
}

function templateError(t: unknown): string | null {
  if (typeof t !== "string" || t.length > MAX_LINK_TEMPLATE) return `an address is a string of at most ${MAX_LINK_TEMPLATE} characters`;
  if (!t.includes("{n}")) return "an address holds {n} where the number goes";
  if (!/^https?:\/\//.test(t)) return "an address starts with http:// or https://";
  const other = /\{[^}]*\}/g.exec(t.split("{n}").join("").split("{host}").join("").split("{path}").join(""));
  if (other) return `${other[0]} is not a placeholder; the placeholders are ${PLACEHOLDERS.join(", ")}`;
  try { new URL(fill(t, "example.com", "owner/repo")); } catch { return "it is not an address"; }
  return null;
}

/** Put the host and the path in a template, and keep `{n}`. */
function fill(t: string, host: string, path: string): string {
  return t.split("{host}").join(host).split("{path}").join(path);
}

/**
 * The links of one project: each template with the host and the path of its
 * repository put in, and `{n}` kept for the client. A project with no
 * repository identity gets none, and so does a template whose literal host
 * is not the project's host.
 */
export function resolveLinks(templates: ForgeLinks | undefined, identity: string | null | undefined): ForgeLinks {
  const out: ForgeLinks = {};
  if (!templates || !identity) return out;
  const slash = identity.indexOf("/");
  if (slash <= 0) return out;
  const host = identity.slice(0, slash);
  const path = identity.slice(slash + 1).split("/").filter(Boolean).map(encodeURIComponent).join("/");
  if (!path || !/^[a-z0-9.-]+(?::\d+)?$/i.test(host)) return out;
  for (const k of KEYS) {
    const t = templates[k];
    if (!t) continue;
    const url = fill(t, host, path);
    let parsed: URL;
    try { parsed = new URL(url.split("{n}").join("1")); } catch { continue; }
    if (!t.includes("{host}") && parsed.host.toLowerCase() !== host.toLowerCase()) continue;
    out[k] = url;
  }
  return out;
}
