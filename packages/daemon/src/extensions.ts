/**
 * Extensions, step 1a (#248): the directory, the scope record, the hash
 * approval and the revision.
 *
 * An extension is a directory of plain files at
 * `<COVEY_HOME>/extensions/<name>/`, with a `covey-extension.json` and a
 * `skills/` directory in Claude Code's plugin format. It never lives in a
 * repository and covey never reads one from a worktree: a file a clone brings
 * in would be code of an unknown author.
 *
 * Three facts are kept apart on purpose.
 *
 *  - The files are on disk, and any process of the reader's user may change
 *    them. Nothing here trusts them.
 *  - The *scope record* is in the database: the name, the scope, the
 *    revision, and the approval. A file cannot change its own scope or
 *    approve itself.
 *  - The *approval* is a hash of every file, with the hash of each file, and
 *    the scope it was given for. Before every use the daemon hashes the
 *    files again. A difference means no use, and a note that names the file.
 *
 * What a session receives is never read from the directory a second time:
 * `useExtension` reads the bytes once, hashes those bytes, and builds the
 * plugin from the same bytes. A file changed between the check and the copy
 * cannot reach a session.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fleetKey, projectPool } from "@covey/client";
import {
  EXTENSION_MANIFEST, extensionNameError,
  type ExtensionBundle, type ExtensionInfo, type ExtensionOwner, type ExtensionScope, type ExtensionState, type ForgeLinks, type PanelView, type Project, type ReferenceForm, type SourceInfo,
} from "@covey/protocol";
import { EngineError } from "./engine.js";
import { FORGE_KINDS, type ForgeKind } from "./integrate/forge.js";
import { readForgeLinks } from "./integrate/links.js";
import type { Preset } from "./integrate/preset.js";
import { isVerb, VERB_NAMES, WRITE_VERBS, type VerbName } from "./integrate/verbs.js";
import type { Db } from "./db.js";
import { readRules, type ScopedRules } from "./ruleConfig.js";
import type { Rule } from "./rules.js";
import { isNewThread, isRefresh } from "./rules.js";
import { readSources, type SourceDef } from "./sourceConfig.js";
import { readPanels, type PanelDef } from "./panelConfig.js";
import { readReferences } from "./referenceConfig.js";
import { readActions, type ActionDef } from "./actionConfig.js";

/** The most that one extension may hold. It bounds the work of a hash done before every session. */
export const MAX_EXTENSION_FILES = 500;
export const MAX_EXTENSION_BYTES = 8 * 1024 * 1024;

/** What the database holds for one extension. */
export interface ExtensionRecord {
  name: string;
  scope: ExtensionScope;
  rev: number;
  /** The hash at the last save. */
  hash: string | null;
  approvedHash: string | null;
  /** The hash of each file at the approval, for the note that names the one that changed. */
  approvedFiles: Record<string, string> | null;
  /** The scope the approval was given for. A wider scope is a new question. */
  approvedScope: ExtensionScope | null;
  updatedAt: string;
  approvedAt: string | null;
  /** Set when a person switched the extension off. The approval above is kept, so enabling needs no new hash. */
  disabledAt?: string;
  /** The machine that runs this extension's sources (#248, step 5). Every machine of the scope holds the same one. */
  owner?: ExtensionOwner;
}

/** The files of one directory, read once. */
export interface ExtensionFiles {
  files: Map<string, Buffer>;
  hash: string;
  perFile: Record<string, string>;
}

const PLUGIN_JSON = ".claude-plugin/plugin.json";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/**
 * Read every file under `dir`, refusing what is not a plain file. A symlink is
 * refused rather than followed: it could name a file outside the directory
 * that nobody approved.
 */
export function readExtensionFiles(dir: string): ExtensionFiles | { error: string } {
  if (!existsSync(dir)) return { error: `the directory ${dir} does not exist` };
  const files = new Map<string, Buffer>();
  let bytes = 0;
  const walk = (rel: string): string | null => {
    for (const entry of readdirSync(join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${entry}` : entry;
      const st = lstatSync(join(dir, r));
      if (st.isDirectory()) { const e = walk(r); if (e) return e; continue; }
      if (!st.isFile()) return `${r} is not a plain file (a link or a special file), and an extension holds plain files only`;
      bytes += st.size;
      if (files.size + 1 > MAX_EXTENSION_FILES) return `the extension holds more than ${MAX_EXTENSION_FILES} files`;
      if (bytes > MAX_EXTENSION_BYTES) return `the extension holds more than ${MAX_EXTENSION_BYTES} bytes`;
      files.set(r, readFileSync(join(dir, r)));
    }
    return null;
  };
  try {
    const bad = walk("");
    if (bad) return { error: bad };
  } catch (e) {
    return { error: `could not read ${dir}: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { files, ...hashFiles(files) };
}

/** The hash of a set of files: the path, then the bytes of each, in path order. */
export function hashFiles(files: Map<string, Buffer>): { hash: string; perFile: Record<string, string> } {
  const perFile: Record<string, string> = {};
  const all = createHash("sha256");
  for (const path of [...files.keys()].sort()) {
    perFile[path] = sha(files.get(path)!);
    all.update(`${path}\0${perFile[path]}\n`);
  }
  return { hash: all.digest("hex"), perFile };
}

/** The files that differ between two hashed sets, as paths, added and removed ones too. */
export function changedFiles(was: Record<string, string>, now: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const [p, h] of Object.entries(now)) if (was[p] !== h) out.add(p);
  for (const p of Object.keys(was)) if (!(p in now)) out.add(p);
  return [...out].sort();
}

/**
 * The forge a manifest provides (#251, step 2): one command for each verb.
 * `./` at the start of an argument names a file of the extension.
 */
export interface ForgeManifest { kind: ForgeKind; verbs: Partial<Record<VerbName, string[]>>; links: ForgeLinks }

/** What the manifest says, as far as this covey reads it. */
export interface Manifest { secrets: string[]; unsupported: string[]; forge: ForgeManifest | null; rules: Rule[]; sources: SourceDef[]; panels: PanelDef[]; references: ReferenceForm[]; actions: ActionDef[] }

/** Manifest keys a later step runs. Declared today, they run nothing, and the approval says so. */
const LATER_KEYS: string[] = [];

/** The `forge` key of a manifest, or what is wrong with it. Every `./` path must be a file the hash covers. */
export function readForgeManifest(raw: unknown, files: Map<string, Buffer>): ForgeManifest | null | { error: string } {
  if (raw === undefined) return null;
  const o = raw as { kind?: unknown; verbs?: unknown; links?: unknown };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `"forge" in ${EXTENSION_MANIFEST} must hold one object` };
  if (o.kind !== undefined && !FORGE_KINDS.includes(o.kind as ForgeKind)) return { error: `"forge.kind" is ${JSON.stringify(o.kind)}, and this covey speaks the forge kinds ${FORGE_KINDS.map((k) => `"${k}"`).join(" and ")}` };
  if (!o.verbs || typeof o.verbs !== "object" || Array.isArray(o.verbs)) return { error: `"forge.verbs" in ${EXTENSION_MANIFEST} must map each verb to its command` };
  const verbs: Partial<Record<VerbName, string[]>> = {};
  for (const [verb, argv] of Object.entries(o.verbs)) {
    if (!isVerb(verb)) return { error: `"${verb}" is not a forge verb; the verbs are ${VERB_NAMES.join(", ")}` };
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== "string" || a.includes("\0"))) return { error: `the command of the forge verb ${verb} must be a list of strings: the program, then its arguments` };
    for (const a of argv as string[]) {
      if (a.startsWith("./") && !files.has(a.slice(2))) return { error: `the command of the forge verb ${verb} names ${a}, and the extension holds no such file` };
    }
    verbs[verb] = argv as string[];
  }
  const links = readForgeLinks(o.links);
  if ("error" in links) return links;
  return { kind: (o.kind as ForgeKind | undefined) ?? "github", verbs, links };
}

/** Read `covey-extension.json`, or say what is wrong with it. */
export function readManifest(name: string, files: Map<string, Buffer>): Manifest | { error: string } {
  const raw = files.get(EXTENSION_MANIFEST);
  if (!raw) return { error: `${EXTENSION_MANIFEST} is missing` };
  let m: unknown;
  try { m = JSON.parse(raw.toString("utf8")); } catch (e) { return { error: `${EXTENSION_MANIFEST} is not JSON: ${e instanceof Error ? e.message : String(e)}` }; }
  if (!m || typeof m !== "object" || Array.isArray(m)) return { error: `${EXTENSION_MANIFEST} must hold one object` };
  const o = m as Record<string, unknown>;
  if (o.name !== name) return { error: `${EXTENSION_MANIFEST} names "${String(o.name)}" and the directory is "${name}"` };
  const secrets = o.secrets ?? [];
  if (!Array.isArray(secrets) || secrets.some((s) => typeof s !== "string")) return { error: `"secrets" in ${EXTENSION_MANIFEST} must be a list of names` };
  const forge = readForgeManifest(o.forge, files);
  if (forge && "error" in forge) return forge;
  const rules = readRules(o, files);
  if ("error" in rules) return rules;
  const sources = readSources(o.sources, files);
  if ("error" in sources) return sources;
  const panels = readPanels(o.panels, files);
  if ("error" in panels) return panels;
  const references = readReferences(o.references);
  if ("error" in references) return references;
  const actions = readActions(o.actions, files);
  if ("error" in actions) return actions;
  const unsupported = LATER_KEYS.filter((k) => k in o || [...files.keys()].some((f) => f === k || f.startsWith(`${k}/`) || f === `${k}.json`));
  return { secrets: secrets as string[], unsupported, forge, rules, sources, panels, references, actions };
}

/** The skills of a set of files: each `skills/<dir>/SKILL.md`, by directory name. */
export function skillsOf(files: Map<string, Buffer>): string[] {
  const out = new Set<string>();
  for (const f of files.keys()) {
    const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(f);
    if (m) out.add(m[1]!);
  }
  return [...out].sort();
}

/** A file that starts with `#!` is a script: `./log.sh` as a command needs the bit, and the hash does not carry a mode. */
function markScripts(dir: string, files: Map<string, Buffer>): void {
  for (const [rel, data] of files) if (data.subarray(0, 2).toString("latin1") === "#!") chmodSync(join(dir, rel), 0o755);
}

const sameScope = (a: ExtensionScope | null, b: ExtensionScope) => !!a && JSON.stringify(a) === JSON.stringify(b);

/** Whether an extension of `scope` reaches a session of a project on a machine of `fleet`. */
export function scopeReaches(scope: ExtensionScope, ctx: { fleet: string; pool: string | null }): boolean {
  if (scope.kind === "covey") return true;
  if (scope.kind === "fleet") return fleetKey(scope.fleet) === fleetKey(ctx.fleet);
  return ctx.pool !== null && scope.pool === ctx.pool;
}

/** A scope as a phrase, for a note and for the question the reader answers. */
export function describeScope(scope: ExtensionScope): string {
  if (scope.kind === "covey") return "all of covey on this machine";
  if (scope.kind === "fleet") return `the fleet ${scope.fleet}`;
  return `the project ${scope.pool}`;
}

/** The scope a caller wrote, cut down to the three shapes and nothing else. */
export function readScope(v: unknown): ExtensionScope {
  const o = (v ?? {}) as Record<string, unknown>;
  if (o.kind === "covey") return { kind: "covey" };
  if (o.kind === "fleet" && typeof o.fleet === "string" && o.fleet.trim()) return { kind: "fleet", fleet: fleetKey(o.fleet) };
  if (o.kind === "project" && typeof o.pool === "string" && o.pool.trim()) return { kind: "project", pool: o.pool };
  throw new EngineError("bad_request", `an extension scope is {"kind":"covey"}, {"kind":"fleet","fleet":…} or {"kind":"project","pool":…}`);
}

/** The state of one extension, and the files it was read from. */
interface Inspection { info: ExtensionInfo; read: ExtensionFiles | null }

/**
 * The extensions of one machine. `root` holds the directories; `db` holds the
 * records. `log` is told of every suspension, once for each hash.
 */
export class Extensions {
  /** What each thread has been told about each extension (`thread:name`), so a note is one note and not one per session. */
  private told = new Map<string, string>();

  constructor(
    private db: Db, readonly root: string, private log: (msg: string) => void = () => {},
    private machineName: () => string = () => "this machine", private machineId: () => string = () => "this-machine",
    private machineFleet: () => string | null = () => null,
  ) {}

  /** This machine, as an owner of sources. */
  here(): ExtensionOwner { return { id: this.machineId(), name: this.machineName() }; }

  dirOf(name: string): string { return join(this.root, name); }

  list(): ExtensionInfo[] {
    return this.db.listExtensions().map((r) => this.inspect(r).info);
  }

  /** The record and its state, or `not_found` by name. */
  get(name: string): ExtensionInfo {
    const r = this.db.getExtension(name);
    if (!r) throw new EngineError("not_found", `this machine holds no extension named ${name}`);
    return this.inspect(r).info;
  }

  private inspect(r: ExtensionRecord): Inspection {
    const read = readExtensionFiles(this.dirOf(r.name));
    const base = { name: r.name, scope: r.scope, rev: r.rev, approvedHash: r.approvedHash, ...(r.owner ? { owner: r.owner } : {}) };
    if ("error" in read) return { read: null, info: { ...base, hash: null, state: "invalid", reason: read.error, skills: [], secrets: [], unsupported: [] } };
    const manifest = readManifest(r.name, read.files);
    if ("error" in manifest) return { read: null, info: { ...base, hash: read.hash, state: "invalid", reason: manifest.error, skills: [], secrets: [], unsupported: [] } };
    const held = new Set(this.db.secretKeys("machine", ""));
    const missingSecrets = manifest.secrets.filter((k) => !held.has(k));
    const [state, reason] = this.stateOf(r, read, missingSecrets);
    return { read, info: { ...base, hash: read.hash, state, ...(reason ? { reason } : {}), skills: skillsOf(read.files), secrets: manifest.secrets, unsupported: manifest.unsupported, ...(manifest.forge ? { forge: Object.keys(manifest.forge.verbs) } : {}), ...(manifest.rules.length ? { rules: manifest.rules.map((r) => r.id) } : {}), ...(missingSecrets.length ? { missingSecrets } : {}), ...(manifest.sources.length ? { sources: this.sourceInfos(r, manifest.sources, state, reason) } : {}), ...(manifest.panels.length ? { panels: this.panelViews(r, manifest.panels, state, reason, read.hash) } : {}), ...(manifest.references.length ? { references: manifest.references } : {}), ...(manifest.actions.length ? { actions: manifest.actions.map((a) => ({ id: a.id, label: a.label })) } : {}) } };
  }

  /**
   * Where each panel stands here, and the last answer the owner kept. A
   * machine that is not the owner holds no answer and says where the panel
   * runs; a panel that fails keeps its last good rows and says why (#132).
   */
  private panelViews(r: ExtensionRecord, defs: PanelDef[], state: ExtensionState, reason: string | undefined, hash: string): PanelView[] {
    const owner = r.owner ?? this.here();
    const runsHere = owner.id === this.machineId();
    return defs.map((d) => {
      const st = runsHere ? this.db.getPanelState(r.name, d.id) : null;
      const base = { extension: r.name, id: d.id, place: d.place, title: d.title, scope: r.scope, fleet: this.fleet(), owner: { id: owner.id, name: owner.name }, runsHere, every: d.every, rows: st?.answer?.rows ?? [], ...(st?.answer?.title ? { title: st.answer.title } : {}), ...(st?.at ? { at: st.at } : {}), ...(st?.lastRunAt ? { lastRunAt: st.lastRunAt } : {}) };
      if (!runsHere) return { ...base, state: "elsewhere" as const, reason: `runs on ${owner.name}` };
      if (state !== "approved") return { ...base, state: "stopped" as const, reason: `${r.name} is ${state}${reason ? `: ${reason}` : ""}, so the panel does not run` };
      // An answer of other files is not this panel's: it waits for its run, and the old rows stay under it.
      if (st && st.hash !== hash) return { ...base, state: "waiting" as const };
      if (st?.lastError) return { ...base, state: "failed" as const, reason: st.lastError };
      return { ...base, state: st?.at ? "ok" as const : "waiting" as const };
    });
  }

  /** The fleet of this machine, as the views say it. */
  private fleet(): string | null { return this.machineFleet(); }

  /** Where each source stands here: it runs on the owner and nowhere else, and the row says which. */
  private sourceInfos(r: ExtensionRecord, defs: SourceDef[], state: ExtensionState, reason: string | undefined): SourceInfo[] {
    const owner = r.owner ?? this.here();
    const runsHere = owner.id === this.machineId();
    return defs.map((d) => {
      const st = this.db.getSourceState(r.name, d.id);
      const base = { id: d.id, every: d.every, backfill: d.backfill, runsOn: owner.name, runsHere, ...(st?.lastRunAt ? { lastRunAt: st.lastRunAt } : {}), ...(st?.lastEvents !== undefined ? { lastEvents: st.lastEvents } : {}), ...(st?.notice ? { notice: st.notice } : {}) };
      if (!runsHere) return { ...base, state: "elsewhere" as const, reason: `runs on ${owner.name}, and this machine does not run it` };
      if (state !== "approved") return { ...base, state: "stopped" as const, reason: `it is ${state}${reason ? `: ${reason}` : ""}, so it does not run` };
      if (st?.lastError) return { ...base, state: "failed" as const, reason: st.lastError };
      return { ...base, state: st?.lastRunAt ? "ok" as const : "waiting" as const };
    });
  }

  private stateOf(r: ExtensionRecord, read: ExtensionFiles, missing: string[]): [ExtensionState, string?] {
    if (!r.approvedHash) return ["unapproved"];
    if (r.disabledAt) return ["disabled", `switched off on ${this.machineName()}; covey admin extension enable ${r.name} brings it back`];
    if (r.approvedHash === read.hash && sameScope(r.approvedScope, r.scope)) {
      // It does not run with an empty value: a secret its manifest names and
      // this machine does not hold suspends it here, and only here.
      if (missing.length) return ["suspended", `the secret ${missing.join(", ")} is not set on ${this.machineName()}`];
      return ["approved"];
    }
    if (r.approvedHash !== read.hash) {
      const files = changedFiles(r.approvedFiles ?? {}, read.perFile);
      return ["suspended", `${files.length ? files.join(", ") : "a file"} changed since a person approved it`];
    }
    return ["suspended", `its scope changed to ${describeScope(r.scope)} since a person approved it`];
  }

  /**
   * Record the directory as a set at `scope`: a compare-and-set on `rev`. The
   * revision goes up only when the files or the scope are not what the record
   * held, so a save that changes nothing is not an edit.
   */
  save(name: string, scope: ExtensionScope, rev: number | null, now: string): ExtensionInfo {
    const bad = extensionNameError(name);
    if (bad) throw new EngineError("bad_request", bad);
    const read = readExtensionFiles(this.dirOf(name));
    if ("error" in read) throw new EngineError("bad_request", read.error);
    const manifest = readManifest(name, read.files);
    if ("error" in manifest) throw new EngineError("bad_request", manifest.error);
    return this.db.transaction(() => {
      const was = this.db.getExtension(name);
      this.checkRev(name, was, rev);
      const changed = !was || was.hash !== read.hash || JSON.stringify(was.scope) !== JSON.stringify(scope);
      if (was && !changed) return this.get(name);
      this.db.putExtension({
        approvedHash: null, approvedFiles: null, approvedScope: null, approvedAt: null, ...was,
        name, scope, rev: (was?.rev ?? 0) + 1, hash: read.hash, updatedAt: now,
        owner: was?.owner ?? this.here(),
      });
      return this.get(name);
    });
  }

  /**
   * Move the owner of an extension's sources. This is an act of the reader and
   * covey never does it alone: it is a command, and `covey admin extension
   * owner` asks the reader first. The memory of the sources goes with it, so a
   * machine that becomes the owner starts with an empty table and its first
   * run records and emits nothing, and a machine that stops being the owner
   * does not keep keys that would be stale if the owner came back.
   */
  setOwner(name: string, owner: ExtensionOwner, now: string): ExtensionInfo {
    const r = this.db.getExtension(name);
    if (!r) throw new EngineError("not_found", `this machine holds no extension named ${name}`);
    if (!owner?.id || !owner?.name) throw new EngineError("bad_request", "an owner is a machine, with its id and its name");
    if (r.owner?.id === owner.id) return this.get(name);
    this.db.transaction(() => {
      this.db.putExtension({ ...r, owner: { id: owner.id, name: owner.name }, updatedAt: now });
      this.db.clearSources(name);
    });
    return this.get(name);
  }

  /** The compare of a compare-and-set: refuse by name, and say which revision stands. */
  private checkRev(name: string, was: ExtensionRecord | null, rev: number | null): void {
    if (!was && rev === null) return;
    if (!was) throw new EngineError("conflict", `this machine holds no extension named ${name}, and the write came from rev ${rev}`);
    if (rev === null) throw new EngineError("conflict", `${name} is already here at rev ${was.rev}; read it and write again from that rev`);
    if (rev !== was.rev) throw new EngineError("conflict", `${name} is at rev ${was.rev} on this machine, and the write came from rev ${rev}`);
  }

  /** The sentence the reader answers before an approval: what will be allowed to run. */
  describeApproval(name: string, hash: string, rev: number): string {
    const info = this.get(name);
    this.checkApproval(info, hash, rev);
    const parts = [
      `Approve the extension ${name} for ${describeScope(info.scope)} (rev ${info.rev}, hash ${hash.slice(0, 12)})`,
      info.skills.length ? `it hands ${info.skills.length === 1 ? "this skill" : "these skills"} to every session in that scope: ${info.skills.join(", ")}` : "it holds no skills",
    ];
    if (info.secrets.length) parts.push(`it names the secrets ${info.secrets.join(", ")}, which only its own commands get, and no session's environment ever holds`);
    if (info.forge?.length) {
      const writes = info.forge.filter((v) => (WRITE_VERBS as string[]).includes(v));
      parts.push(`it provides the forge of every project in that scope: ${info.forge.length} commands that run on this machine with its own logins, ${writes.length ? `of which ${writes.join(", ")} write, and run only when a person or an auto policy asked` : "none of which writes"}`);
    }
    if (info.rules?.length) parts.push(this.describeRules(name, info.rules));
    if (info.sources?.length) parts.push(this.describeSources(name, info));
    if (info.panels?.length) parts.push(this.describePanels(name, info));
    if (info.unsupported.length) parts.push(`it declares ${info.unsupported.join(", ")}, which this version of covey does not run`);
    return parts.join("; ");
  }

  private checkApproval(info: ExtensionInfo, hash: string, rev: number): void {
    if (info.state === "invalid") throw new EngineError("bad_request", `${info.name} cannot be approved: ${info.reason}`);
    if (rev !== info.rev) throw new EngineError("conflict", `${info.name} is at rev ${info.rev} on this machine, and the approval is for rev ${rev}`);
    if (info.hash !== hash) throw new EngineError("conflict", `the files of ${info.name} on this machine hash to ${info.hash}, not to the ${hash} that was approved, so nothing is approved`);
  }

  /** Record the approval. The daemon hashes its own files and compares; it never takes the caller's word. */
  approve(name: string, hash: string, rev: number, now: string): ExtensionInfo {
    return this.db.transaction(() => {
      const r = this.db.getExtension(name);
      if (!r) throw new EngineError("not_found", `this machine holds no extension named ${name}`);
      const { info, read } = this.inspect(r);
      this.checkApproval(info, hash, rev);
      this.db.putExtension({ ...r, approvedHash: hash, approvedFiles: read!.perFile, approvedScope: r.scope, approvedAt: now, updatedAt: now });
      for (const k of this.told.keys()) if (k.endsWith(`:${name}`)) this.told.delete(k);
      return this.get(name);
    });
  }

  /**
   * Switch an approved extension off, or on again. Both keep the files, the
   * scope, the rev and the approval, so neither is an edit: the rev does not
   * move and the hash stays what a person approved. The switch belongs to this
   * machine and is never sent with `put`.
   */
  setEnabled(name: string, enabled: boolean, now: string): ExtensionInfo {
    return this.db.transaction(() => {
      const r = this.db.getExtension(name);
      if (!r) throw new EngineError("not_found", `this machine holds no extension named ${name}`);
      if (!r.approvedHash) throw new EngineError("bad_request", `${name} is not approved, so it runs nothing and there is nothing to ${enabled ? "enable" : "disable"}`);
      if (enabled === !r.disabledAt) throw new EngineError("conflict", `${name} is already ${enabled ? "enabled" : "disabled"}`);
      const { disabledAt: _off, ...rest } = r;
      this.db.putExtension(enabled ? { ...rest, updatedAt: now } : { ...rest, disabledAt: now, updatedAt: now });
      for (const k of this.told.keys()) if (k.endsWith(`:${name}`)) this.told.delete(k);
      return this.get(name);
    });
  }

  /** Forget the record and take the directory away, at `rev`. */
  remove(name: string, rev: number): void {
    const r = this.db.getExtension(name);
    if (!r) throw new EngineError("not_found", `this machine holds no extension named ${name}`);
    this.checkRev(name, r, rev);
    this.db.deleteExtension(name);
    this.db.clearSources(name);
    rmSync(this.dirOf(name), { recursive: true, force: true });
    for (const k of this.told.keys()) if (k.endsWith(`:${name}`)) this.told.delete(k);
  }

  /**
   * The environment of one command of an extension: the machine secrets its
   * manifest names, and nothing else. This and `Engine.decisionKey` are the
   * two readers of a machine secret's value. It throws when the extension is not approved here or
   * when a named secret has no value, so a command never runs with an empty
   * one.
   */
  commandEnv(name: string): Record<string, string> {
    const info = this.get(name);
    if (info.state !== "approved") throw new EngineError("not_approved", `${name} is ${info.state} on this machine${info.reason ? `: ${info.reason}` : ""}`);
    const all = this.db.secretValues("machine", "");
    const env: Record<string, string> = {};
    for (const k of info.secrets) env[k] = all[k]!;
    return env;
  }

  /** The files of one extension, ready to be written on another machine. No secret value is in it. */
  exportBundle(name: string): ExtensionBundle {
    const r = this.db.getExtension(name);
    if (!r) throw new EngineError("not_found", `this machine holds no extension named ${name}`);
    const read = readExtensionFiles(this.dirOf(name));
    if ("error" in read) throw new EngineError("bad_request", read.error);
    const files: Record<string, string> = {};
    for (const [p, b] of read.files) files[p] = b.toString("base64");
    return { name, scope: r.scope, rev: r.rev, hash: read.hash, files, owner: r.owner ?? this.here() };
  }

  /**
   * Write the files, the scope and the rev that another machine sent, in one
   * step. The files are written aside, hashed, and compared with the hash the
   * sender gave before they replace anything. The approval is left as it was:
   * it names a hash, and a directory at another hash is suspended.
   */
  put(bundle: ExtensionBundle, rev: number | null, now: string, owner?: ExtensionOwner): ExtensionInfo {
    const name = String(bundle?.name ?? "");
    const bad = extensionNameError(name);
    if (bad) throw new EngineError("bad_request", bad);
    const scope = readScope(bundle.scope);
    if (!Number.isInteger(bundle.rev) || bundle.rev < 1) throw new EngineError("bad_request", "the bundle carries no rev");
    const files = this.decodeBundle(bundle);
    // The rules in a bundle are read the way a save reads them, so an edit that
    // switches off a rule the review gate needs is refused here by name too.
    const manifest = readManifest(name, files.files);
    if ("error" in manifest && "gate" in manifest) throw new EngineError("bad_request", manifest.error);
    if (files.hash !== bundle.hash) throw new EngineError("conflict", `the files of ${name} hash to ${files.hash} here, not to the ${bundle.hash} that was sent, so nothing was written`);
    return this.db.transaction(() => {
      const was = this.db.getExtension(name);
      this.checkRev(name, was, rev);
      if (was && bundle.rev < was.rev) throw new EngineError("conflict", `${name} is at rev ${was.rev} on this machine, newer than the rev ${bundle.rev} that was sent`);
      if (was && bundle.rev === was.rev && was.hash !== files.hash) throw new EngineError("conflict", `${name} is at rev ${was.rev} on this machine with other files than the ones sent at that rev; read both and save one as the next rev`);
      this.replaceFiles(name, files.files);
      this.db.putExtension({
        approvedHash: null, approvedFiles: null, approvedScope: null, approvedAt: null, ...was,
        name, scope, rev: bundle.rev, hash: files.hash, updatedAt: now,
        // The owner is the reader's choice at install: the machine the files came
        // from, unless they named another. A put of newer files never moves it.
        owner: owner ?? was?.owner ?? bundle.owner ?? this.here(),
      });
      if (owner && was?.owner && was.owner.id !== owner.id) this.db.clearSources(name);
      return this.get(name);
    });
  }

  /** The bytes of a bundle, with every path checked: a plain relative path inside the directory, and no more than the bounds. */
  private decodeBundle(bundle: ExtensionBundle): ExtensionFiles {
    const entries = Object.entries(bundle.files ?? {});
    if (entries.length > MAX_EXTENSION_FILES) throw new EngineError("bad_request", `the extension holds more than ${MAX_EXTENSION_FILES} files`);
    const files = new Map<string, Buffer>();
    let bytes = 0;
    for (const [path, b64] of entries) {
      const parts = path.split("/");
      if (!path || path.includes("\\") || path.includes("\0") || parts.some((x) => x === "" || x === "." || x === "..")) throw new EngineError("bad_request", `"${path}" is not a path inside an extension`);
      const data = Buffer.from(String(b64), "base64");
      bytes += data.length;
      if (bytes > MAX_EXTENSION_BYTES) throw new EngineError("bad_request", `the extension holds more than ${MAX_EXTENSION_BYTES} bytes`);
      files.set(path, data);
    }
    return { files, ...hashFiles(files) };
  }

  /** Put `files` where the directory of `name` is, and take whatever else stood there away. */
  private replaceFiles(name: string, files: Map<string, Buffer>): void {
    const dir = this.dirOf(name);
    const tmp = `${dir}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    for (const [rel, data] of files) { mkdirSync(dirname(join(tmp, rel)), { recursive: true }); writeFileSync(join(tmp, rel), data); }
    // The old directory is moved aside and removed after the new one is in
    // place, so a crash between the two leaves a directory and never a record
    // with none.
    const old = `${dir}.old-${process.pid}`;
    rmSync(old, { recursive: true, force: true });
    if (existsSync(dir)) renameSync(dir, old);
    renameSync(tmp, dir);
    rmSync(old, { recursive: true, force: true });
  }

  /**
   * The plugin directories of the approved extensions that reach a session,
   * and a sentence for each one that would have but is suspended. A suspended
   * extension gives nothing, and the sentence names the file.
   */
  useExtensions(project: Project | null, fleet: string, threadId = ""): { plugins: string[]; suspended: { name: string; text: string; once: boolean }[] } {
    const ctx = { fleet, pool: project ? projectPool(project) : null };
    const plugins: string[] = [];
    const suspended: { name: string; text: string; once: boolean }[] = [];
    for (const r of this.db.listExtensions()) {
      if (!scopeReaches(r.scope, ctx)) continue;
      const { info, read } = this.inspect(r);
      if (info.state === "approved" && read) { const dir = this.pluginFor(r.name, read); if (dir) plugins.push(dir); continue; }
      if (info.state === "suspended" || (info.state === "invalid" && r.approvedHash)) {
        const again = info.missingSecrets?.length && info.approvedHash === info.hash
          ? `A person must set it on this machine (\`covey admin secret set NAME --machine\` in the covey chat).`
          : `A person must approve it again (\`covey admin extension approve ${r.name}\` in the covey chat).`;
        const text = `The extension ${r.name} is suspended and gives this session nothing: ${info.reason}. ${again}`;
        const key = `${info.state}:${info.hash}:${info.reason}`;
        const once = this.told.get(`${threadId}:${r.name}`) !== key;
        this.told.set(`${threadId}:${r.name}`, key);
        if (once) this.log(`extension ${r.name} suspended: ${info.reason}`);
        suspended.push({ name: r.name, text, once });
      }
    }
    return { plugins, suspended };
  }

  /**
   * A Claude Code plugin made from the extension's `skills/`, at a directory
   * named by the hash, so the same bytes are written once and a changed
   * extension never reuses an old copy. The bytes are the ones that were
   * hashed a moment ago.
   */
  private pluginFor(name: string, read: ExtensionFiles): string | null {
    const skills = [...read.files.keys()].filter((f) => f.startsWith("skills/"));
    if (!skills.length) return null;
    const dir = join(this.root, ".plugins", `${name}-${read.hash.slice(0, 16)}`);
    // What the plugin must hold, byte for byte: the bytes hashed a moment ago.
    const want = new Map<string, Buffer>([[PLUGIN_JSON, Buffer.from(JSON.stringify({ name: `ext-${name}`, version: "0.0.0", description: `The skills of the covey extension ${name}.` }))]]);
    for (const f of skills) want.set(f, read.files.get(f)!);
    return this.materialise(dir, want);
  }

  /**
   * Write `want` at `dir`, unless `dir` already holds exactly that. A built
   * copy is reused only when it is exactly that: it lies in the same tree as
   * the extension and the same user can write to it, so a copy that was
   * edited, or that holds one file more, is thrown away and built again.
   */
  private materialise(dir: string, want: Map<string, Buffer>): string | null {
    if (this.holds(dir, want)) { markScripts(dir, want); return dir; }
    const tmp = `${dir}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    for (const [rel, data] of want) { mkdirSync(dirname(join(tmp, rel)), { recursive: true }); writeFileSync(join(tmp, rel), data); }
    markScripts(tmp, want);
    rmSync(dir, { recursive: true, force: true });
    try { renameSync(tmp, dir); } catch { rmSync(tmp, { recursive: true, force: true }); return null; }
    return dir;
  }

  /** The extension that provides a project's forge, by the narrowest scope, or null for the built-in. */
  private forgeExtension(project: Project | null, fleet: string): { r: ExtensionRecord; info: ExtensionInfo; read: ExtensionFiles } | null {
    const ctx = { fleet, pool: project ? projectPool(project) : null };
    const rank = (s: ExtensionScope) => (s.kind === "project" ? 3 : s.kind === "fleet" ? 2 : 1);
    let best: { r: ExtensionRecord; info: ExtensionInfo; read: ExtensionFiles } | null = null;
    for (const r of this.db.listExtensions()) {
      if (!scopeReaches(r.scope, ctx)) continue;
      const { info, read } = this.inspect(r);
      if (!read || !info.forge) continue;
      if (!best || rank(r.scope) > rank(best.r.scope)) best = { r, info, read };
    }
    return best;
  }

  /**
   * The link templates of the forge an extension provides to a project
   * (#282), as `forgePreset` chooses it, but with no copy of the files: a
   * client asks for these each time a project is sent. Null when no extension
   * provides the forge, so the built-in decides. An extension that may not
   * run gives no link, as it gives no verb.
   */
  forgeLinks(project: Project | null, fleet: string): ForgeLinks | null {
    const best = this.forgeExtension(project, fleet);
    if (!best) return null;
    if (best.info.state !== "approved") return {};
    const manifest = readManifest(best.r.name, best.read.files);
    return "error" in manifest || !manifest.forge ? {} : manifest.forge.links;
  }

  /**
   * The forge an extension provides to a project (#251, step 2). The
   * narrowest scope wins, as a model choice does. An extension that provides a
   * forge and is not approved here gives a *refusal* and not the next forge:
   * a project that chose its own forge must never be served another one in
   * silence. Its commands run from a copy of the bytes that were hashed a
   * moment ago, so a file changed after the check cannot run.
   */
  forgePreset(project: Project | null, fleet: string): Preset | null {
    const best = this.forgeExtension(project, fleet);
    if (!best) return null;
    const { r, info, read } = best;
    if (info.state !== "approved") return { name: r.name, kind: "github", source: "extension", verbs: {}, env: {}, refused: `the forge preset ${r.name} is ${info.state}${info.reason ? `: ${info.reason}` : ""}; a person must approve it (\`covey admin extension approve ${r.name}\` in the covey chat)` };
    const manifest = readManifest(r.name, read.files);
    if ("error" in manifest || !manifest.forge) return null;
    const want = new Map(read.files);
    const dir = this.materialise(join(this.root, ".runs", `${r.name}-${read.hash.slice(0, 16)}`), want);
    if (!dir) return { name: r.name, kind: "github", source: "extension", verbs: {}, env: {}, refused: `the forge preset ${r.name} could not be prepared to run` };
    const verbs: Preset["verbs"] = {};
    for (const [verb, argv] of Object.entries(manifest.forge.verbs) as [VerbName, string[]][]) verbs[verb] = argv.map((a) => (a.startsWith("./") ? join(dir, a.slice(2)) : a));
    return { name: r.name, kind: manifest.forge.kind, source: "extension", verbs, env: this.commandEnv(r.name), links: manifest.forge.links };
  }

  /**
   * The action a reply's link names (#277), for a thread of `project`. The id
   * is all the link carries; the command comes from the manifest of an
   * approved extension that reaches the project. An id two extensions both
   * define is refused by name, because a click must never pick between them
   * for the reader. An extension that is not approved gives a refusal and not
   * the next one.
   */
  findAction(project: Project | null, fleet: string, id: string): { extension: string; hash: string; def: ActionDef } {
    const ctx = { fleet, pool: project ? projectPool(project) : null };
    const found: { extension: string; hash: string; def: ActionDef }[] = [];
    const refused: string[] = [];
    // A switched-off extension says how to switch it on (its reason); approval would not bring it back.
    let unapproved = false;
    for (const r of this.db.listExtensions()) {
      if (!scopeReaches(r.scope, ctx)) continue;
      const { info, read } = this.inspect(r);
      if (!info.actions?.some((a) => a.id === id)) continue;
      if (info.state !== "approved" || !read) {
        refused.push(`${r.name} is ${info.state}${info.reason ? `: ${info.reason}` : ""}`);
        if (info.state !== "disabled") unapproved = true;
        continue;
      }
      const m = readManifest(r.name, read.files);
      const def = "error" in m ? undefined : m.actions.find((a) => a.id === id);
      if (def) found.push({ extension: r.name, hash: read.hash, def });
    }
    if (found.length > 1) throw new EngineError("bad_request", `the action ${id} is defined by ${found.map((f) => f.extension).join(" and ")}; covey runs none of them until one extension is left`);
    if (found.length === 0) throw new EngineError("not_found", refused.length ? `the action ${id} does not run: ${refused.join("; ")}${unapproved ? "; a person must approve it (\`covey admin extension approve <name>\` in the covey chat)" : ""}` : `no approved extension that reaches this project defines an action ${id}`);
    return found[0]!;
  }

  /**
   * The rules of the approved extensions that reach a project, with the hash
   * their files had when they were read (#251, step 4). An extension that is
   * not approved gives none: a person has not read it. `notInForce` names
   * each one that holds rules and gives none.
   */
  rulesFor(project: Project | null, fleet: string) {
    return this.rulesIn({ fleet, pool: project ? projectPool(project) : null });
  }

  /** The scope a source's events are read in: its extension's own. A project scope names a pool, and a wider one names none. */
  scopeCtxOf(name: string, fleet: string): { fleet: string; pool: string | null } {
    const s = this.db.getExtension(name)?.scope;
    return { fleet, pool: s?.kind === "project" ? s.pool : null };
  }

  rulesIn(ctx: { fleet: string; pool: string | null }): { sets: ScopedRules[]; notInForce: { extension: string; why: string }[] } {
    const sets: ScopedRules[] = [];
    const notInForce: { extension: string; why: string }[] = [];
    for (const r of this.db.listExtensions()) {
      if (!scopeReaches(r.scope, ctx)) continue;
      const { info, read } = this.inspect(r);
      if (info.state === "approved" && read) {
        const m = readManifest(r.name, read.files);
        if (!("error" in m) && m.rules.length) sets.push({ extension: r.name, hash: read.hash, rank: r.scope.kind === "project" ? 3 : r.scope.kind === "fleet" ? 2 : 1, rules: m.rules });
      } else if (info.state !== "approved" && (info.rules?.length || r.approvedHash)) {
        notInForce.push({ extension: r.name, why: `it is ${info.state}${info.reason ? `: ${info.reason}` : ""}` });
      }
    }
    return { sets, notInForce };
  }

  /** The sentence that says what the sources of an extension would run, and where. */
  private describeSources(name: string, info: ExtensionInfo): string {
    const read = readExtensionFiles(this.dirOf(name));
    const m = "error" in read ? null : readManifest(name, read.files);
    const owner = info.owner ?? this.here();
    if (!m || "error" in m) return `it holds the sources ${info.sources!.map((x) => x.id).join(", ")}`;
    const each = m.sources.map((d) => `\`${d.run.join(" ")}\` every ${d.every} (limit ${Math.round(d.timeoutMs / 1000)}s; ${d.backfill ? "its first run makes an event for everything it prints" : "its first run records what it prints and makes no event"})`);
    return `it runs ${m.sources.length === 1 ? "this source" : "these sources"} on one machine only, ${owner.name}, which holds the secrets and the record of what was seen: ${each.join("; ")}`;
  }

  /** The sentence that says what the panels of an extension would run, and where. */
  private describePanels(name: string, info: ExtensionInfo): string {
    const read = readExtensionFiles(this.dirOf(name));
    const m = "error" in read ? null : readManifest(name, read.files);
    const owner = info.owner ?? this.here();
    if (!m || "error" in m) return `it holds the panels ${info.panels!.map((x) => x.id).join(", ")}`;
    const each = m.panels.map((d) => `\`${d.run.join(" ")}\` every ${d.every} for the ${d.place} (limit ${Math.round(d.timeoutMs / 1000)}s${d.reads ? `; it reads the newest ${d.reads.limit} events of ${d.reads.kinds.join(", ")} from this machine's journal` : ""})`);
    return `it runs ${m.panels.length === 1 ? "this panel" : "these panels"} on one machine only, ${owner.name}, which holds the secrets: ${each.join("; ")}. The rows it prints are shown to every client, and no code of it runs in a client`;
  }

  /** The sentence that says what the rules of an extension would do, for the question the reader answers. */
  private describeRules(name: string, ids: string[]): string {
    const read = readExtensionFiles(this.dirOf(name));
    const m = "error" in read ? null : readManifest(name, read.files);
    if (!m || "error" in m) return `it holds the rules ${ids.join(", ")}`;
    const each = m.rules.map((r) => {
      if (r.off) return `${r.id} switches off the rule of that name`;
      const on = Array.isArray(r.on) ? r.on.join(" or ") : r.on;
      const acts = r.do.map((a) => {
        if (typeof a === "string") return a;
        if (isRefresh(a)) return `runs the panel ${a.refresh} at once, on the machine that owns it`;
        if (isNewThread(a)) return `starts a thread in the project ${a.newThread.project}${a.newThread.machine ? ` on ${a.newThread.machine}` : ""}, with the brief of the event as its first message`;
        return `runs \`${a.run.join(" ")}\` on this machine (limit ${Math.round((a.timeoutMs ?? 30_000) / 1000)}s)`;
      }).join(", then ");
      return `${r.id}: on ${on}, ${acts}`;
    });
    return `it holds ${m.rules.length} rule${m.rules.length === 1 ? "" : "s"} that act whenever a thread in that scope has the event (${each.join("; ")})`;
  }

  /**
   * What a `run` action starts, from a copy of the bytes that were hashed a
   * moment ago: the program and its arguments with every `./` made a path in
   * the copy, the directory the command works in, and the secrets its manifest
   * names. It refuses when the extension is not approved now, and when its
   * files are not the ones the rule was read from.
   */
  prepareRun(source: { extension: string; hash: string }, argv: string[]): { argv: string[]; cwd: string; env: Record<string, string> } {
    const r = this.db.getExtension(source.extension);
    if (!r) throw new EngineError("not_found", `this machine holds no extension named ${source.extension}`);
    const { info, read } = this.inspect(r);
    if (info.state !== "approved" || !read) throw new EngineError("not_approved", `${source.extension} is ${info.state}${info.reason ? `: ${info.reason}` : ""}; a person must approve it again`);
    if (read.hash !== source.hash) throw new EngineError("conflict", `the files of ${source.extension} changed after this rule was read; the next event reads the rules again`);
    const dir = this.materialise(join(this.root, ".runs", `${source.extension}-${read.hash.slice(0, 16)}`), new Map(read.files));
    if (!dir) throw new EngineError("internal", `the extension ${source.extension} could not be prepared to run`);
    const cwd = join(this.root, ".data", source.extension);
    mkdirSync(cwd, { recursive: true });
    return { argv: argv.map((a) => (a.startsWith("./") ? join(dir, a.slice(2)) : a)), cwd, env: this.commandEnv(source.extension) };
  }

  /**
   * The sources this machine runs now: the extensions it owns the sources of,
   * that a person approved at the hash their files have now. Each carries the
   * hash, so the run is prepared from the bytes that were hashed. An extension
   * that is not approved, or whose secret is missing, runs nothing: its row
   * says so (`sourceInfos`).
   */
  ownedSources(): { name: string; hash: string; scope: ExtensionScope; sources: SourceDef[] }[] {
    const out: { name: string; hash: string; scope: ExtensionScope; sources: SourceDef[] }[] = [];
    for (const r of this.db.listExtensions()) {
      if ((r.owner ?? this.here()).id !== this.machineId()) continue;
      const { info, read } = this.inspect(r);
      if (info.state !== "approved" || !read) continue;
      const m = readManifest(r.name, read.files);
      if (!("error" in m) && m.sources.length) out.push({ name: r.name, hash: read.hash, scope: r.scope, sources: m.sources });
    }
    return out;
  }

  /** The panels this machine runs now: the same rule as `ownedSources`, for the same reason. */
  ownedPanels(): { name: string; hash: string; scope: ExtensionScope; panels: PanelDef[] }[] {
    const out: { name: string; hash: string; scope: ExtensionScope; panels: PanelDef[] }[] = [];
    for (const r of this.db.listExtensions()) {
      if ((r.owner ?? this.here()).id !== this.machineId()) continue;
      const { info, read } = this.inspect(r);
      if (info.state !== "approved" || !read) continue;
      const m = readManifest(r.name, read.files);
      if (!("error" in m) && m.panels.length) out.push({ name: r.name, hash: read.hash, scope: r.scope, panels: m.panels });
    }
    return out;
  }

  /** Whether `dir` holds exactly these files with exactly these bytes. */
  private holds(dir: string, want: Map<string, Buffer>): boolean {
    const have = readExtensionFiles(dir);
    if ("error" in have || have.files.size !== want.size) return false;
    return [...want].every(([f, b]) => have.files.get(f)?.equals(b));
  }
}
