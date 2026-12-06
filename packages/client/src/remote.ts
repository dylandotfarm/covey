/**
 * A project's remote URL as it may leave this machine (#258).
 *
 * `Project.remoteUrl` keeps the URL whole, and a token or a password in its
 * userinfo is the reader's own credential. That credential never goes to
 * another machine: not in `project copy`, and not in the export of a thread
 * that moves. Pure, so the CLI and the daemon read one rule.
 */
import type { Project } from "@covey/protocol";

/**
 * A URL for a project that carries no credential, or null. The remote goes
 * as it is when nothing in it is secret (an ssh form, a path, or an https URL
 * with no userinfo). Otherwise the URL is built from the repository's name, as
 * `https://` plus `repositoryIdentity`, and each machine works out its own way
 * to clone it (`cloneUrlsFor`). Null when no such URL can be built.
 */
export function cleanRemote(p: { remoteUrl?: string | null } & Pick<Project, "repositoryIdentity">): string | null {
  const url = p.remoteUrl?.trim();
  if (url) {
    const m = /^([a-z+]+):\/\/([^/]*)@/i.exec(url);
    const secret = m ? (m[1]!.toLowerCase() !== "ssh" || m[2]!.includes(":")) : false;
    if (!secret) return url;
  }
  const id = p.repositoryIdentity;
  return id && /^[^/\s@:]+\.[^/\s@:]+\/[^\s@]+\/[^\s@]+$/.test(id) ? `https://${id}.git` : null;
}
