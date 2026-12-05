/**
 * The forge covey ships (#251, step 2): the GitHub preset, as a built-in
 * extension. It is an extension in every way but one: it lives in covey's own
 * install, beside `pty/`, and not in `<COVEY_HOME>/extensions/`, and covey
 * approved it when it wrote it. A reader who installs nothing gets it, and
 * gets what covey did before there were verbs.
 *
 * A reader's own approved extension that provides a forge takes its place for
 * the projects in that extension's scope (`Extensions.forgePreset`).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { EXTENSION_MANIFEST } from "@covey/protocol";
import type { Preset } from "./preset.js";
import type { VerbName } from "./verbs.js";
import { readForgeManifest } from "../extensions.js";

/** The directory of the built-in GitHub extension. */
export const BUILTIN_GITHUB_DIR = fileURLToPath(new URL("../../extensions/github/", import.meta.url));

/** The built-in preset, read from its manifest. Throws when covey's own files are broken. */
export function builtinGithubPreset(dir = BUILTIN_GITHUB_DIR): Preset {
  const manifest = JSON.parse(readFileSync(join(dir, EXTENSION_MANIFEST), "utf8")) as { forge?: unknown };
  // The `./` paths are checked against the files of the directory, as for any extension.
  const files = new Map<string, Buffer>();
  for (const f of ["forge/github.mjs"]) files.set(f, readFileSync(join(dir, f)));
  const forge = readForgeManifest(manifest.forge, files);
  if (!forge || "error" in forge) throw new Error(`the built-in GitHub extension is broken: ${forge ? forge.error : "it has no forge"}`);
  const verbs: Preset["verbs"] = {};
  for (const [verb, argv] of Object.entries(forge.verbs) as [VerbName, string[]][]) verbs[verb] = argv.map((a) => (a.startsWith("./") ? join(dir, a.slice(2)) : a));
  return { name: "github", source: "built-in", verbs, env: {} };
}
