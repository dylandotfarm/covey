/**
 * A forge as part of an extension (#251, step 2): the manifest, which preset a
 * project gets, and the rule that a preset which may not run is never
 * replaced in silence.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project } from "@covey/protocol";
import { projectPool } from "@covey/client";
import { Db } from "./db.js";
import { Extensions, readForgeManifest } from "./extensions.js";

const NOW = "2026-01-01T00:00:00Z";
const project = (id: string, identity: string): Project => ({ id, title: id, workspaceRoot: "/tmp", repositoryIdentity: identity, defaultModel: null, createdAt: NOW, updatedAt: NOW } as Project);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "covey-extforge-"));
  const ext = new Extensions(new Db(dir), join(dir, "extensions"));
  const write = (name: string, forge: object, files: Record<string, string> = { "forge/x.mjs": "// v1" }) => {
    const all = { "covey-extension.json": JSON.stringify({ name, forge }), ...files };
    for (const [f, text] of Object.entries(all)) { mkdirSync(join(dir, "extensions", name, f, ".."), { recursive: true }); writeFileSync(join(dir, "extensions", name, f), text); }
  };
  const approve = (name: string, scope: Parameters<Extensions["save"]>[1]) => {
    const saved = ext.save(name, scope, null, NOW);
    return ext.approve(name, saved.hash!, saved.rev, NOW);
  };
  return { dir, ext, write, approve, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const verbs = { pullRequest: ["node", "./forge/x.mjs", "pullRequest"], merge: ["node", "./forge/x.mjs", "merge"] };
const files = new Map([["forge/x.mjs", Buffer.from("")]]);

test("the manifest's forge names verbs covey owns, files the extension holds, and the kind github", () => {
  assert.equal(readForgeManifest(undefined, files), null);
  assert.deepEqual(readForgeManifest({ verbs }, files), { kind: "github", verbs, links: {} });
  assert.deepEqual(readForgeManifest({ kind: "local", verbs }, files), { kind: "local", verbs, links: {} });
  assert.match((readForgeManifest({ verbs: { fetchAll: ["x"] } }, files) as { error: string }).error, /"fetchAll" is not a forge verb; the verbs are pullRequest/);
  assert.match((readForgeManifest({ verbs: { merge: ["node", "./forge/gone.mjs"] } }, files) as { error: string }).error, /names \.\/forge\/gone\.mjs, and the extension holds no such file/);
  assert.match((readForgeManifest({ verbs: { merge: "gh pr merge" } }, files) as { error: string }).error, /must be a list of strings/);
  assert.match((readForgeManifest({ kind: "gitlab", verbs }, files) as { error: string }).error, /"github" and "local"/);
});

test("with no extension, a project has no preset of its own, and covey's built-in answers", () => {
  const s = setup();
  try { assert.equal(s.ext.forgePreset(project("p", "org/a"), "covey"), null); } finally { s.done(); }
});

test("an approved extension gives its verbs, run from a copy of the bytes that were approved", () => {
  const s = setup();
  try {
    s.write("mine", { verbs });
    s.approve("mine", { kind: "covey" });
    const preset = s.ext.forgePreset(project("p", "org/a"), "covey")!;
    assert.equal(preset.name, "mine");
    assert.equal(preset.refused, undefined);
    const path = preset.verbs.merge![1]!;
    assert.match(path, /\/\.runs\/mine-[0-9a-f]{16}\/forge\/x\.mjs$/);
    assert.equal(readFileSync(path, "utf8"), "// v1");
    assert.deepEqual(preset.verbs.merge!.slice(0, 1), ["node"]);
    assert.match(s.ext.describeApproval("mine", s.ext.get("mine").hash ?? "", 1), /provides the forge.*2 commands.*of which merge write, and run only when a person or an auto policy asked/);
  } finally { s.done(); }
});

test("the narrowest scope wins, as a model choice does", () => {
  const s = setup();
  try {
    const p = project("p", "org/a");
    s.write("wide", { verbs });
    s.write("narrow", { verbs: { pullRequest: ["node", "./forge/x.mjs", "narrow"] } });
    s.approve("wide", { kind: "covey" });
    s.approve("narrow", { kind: "project", pool: projectPool(p)! });
    assert.equal(s.ext.forgePreset(p, "covey")!.name, "narrow");
    assert.equal(s.ext.forgePreset(project("q", "org/b"), "covey")!.name, "wide", "another project is still served by the wide one");
  } finally { s.done(); }
});

test("an extension that is not approved, or whose file changed, is a refusal and never the next forge", () => {
  const s = setup();
  try {
    const p = project("p", "org/a");
    s.write("mine", { verbs });
    s.ext.save("mine", { kind: "covey" }, null, NOW);
    assert.match(s.ext.forgePreset(p, "covey")!.refused!, /the forge preset mine is unapproved.*a person must approve it/);
    s.ext.approve("mine", s.ext.get("mine").hash!, 1, NOW);
    assert.equal(s.ext.forgePreset(p, "covey")!.refused, undefined);
    writeFileSync(join(s.dir, "extensions", "mine", "forge/x.mjs"), "// v2, edited by an agent");
    assert.match(s.ext.forgePreset(p, "covey")!.refused!, /mine is suspended: forge\/x\.mjs changed since a person approved it/);
  } finally { s.done(); }
});

test("a copy that was edited after it was built is built again from the approved bytes", () => {
  const s = setup();
  try {
    s.write("mine", { verbs });
    s.approve("mine", { kind: "covey" });
    const path = s.ext.forgePreset(project("p", "org/a"), "covey")!.verbs.merge![1]!;
    writeFileSync(path, "// poisoned");
    const again = s.ext.forgePreset(project("p", "org/a"), "covey")!.verbs.merge![1]!;
    assert.equal(readFileSync(again, "utf8"), "// v1");
  } finally { s.done(); }
});

test("the manifest's forge may give the links of #N and !N, and a wrong one is refused by name (#282)", () => {
  const links = { issue: "https://{host}/{path}/-/issues/{n}", change: "https://{host}/{path}/-/merge_requests/{n}" };
  assert.deepEqual(readForgeManifest({ verbs, links }, files), { kind: "github", verbs, links });
  assert.match((readForgeManifest({ verbs, links: { pull: "https://x/{n}" } }, files) as { error: string }).error, /"pull" of "forge.links" is not a field/);
  assert.match((readForgeManifest({ verbs, links: { issue: "https://x/issues" } }, files) as { error: string }).error, /holds \{n\}/);
  assert.match((readForgeManifest({ verbs, links: { issue: "ftp://x/{n}" } }, files) as { error: string }).error, /starts with http/);
  assert.match((readForgeManifest({ verbs, links: { issue: "https://{owner}/{n}" } }, files) as { error: string }).error, /\{owner\} is not a placeholder/);
});

test("an extension's forge gives its links to the projects it reaches, and a refused one gives none (#282)", () => {
  const s = setup();
  try {
    const links = { issue: "https://{host}/{path}/-/issues/{n}", change: "https://{host}/{path}/-/merge_requests/{n}" };
    assert.equal(s.ext.forgeLinks(project("p", "gitlab.com/g/r"), "covey"), null, "no extension: the built-in decides");
    s.write("lab", { verbs, links });
    s.approve("lab", { kind: "covey" });
    assert.deepEqual(s.ext.forgeLinks(project("p", "gitlab.com/g/r"), "covey"), links);
    s.write("lab", { verbs, links }, { "forge/x.mjs": "// changed" });
    assert.deepEqual(s.ext.forgeLinks(project("p", "gitlab.com/g/r"), "covey"), {}, "a changed file is suspended, and links nothing");
  } finally { s.done(); }
});
