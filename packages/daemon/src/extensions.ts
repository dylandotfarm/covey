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
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fleetKey, projectPool } from "@covey/client";
import {
  EXTENSION_MANIFEST, extensionNameError,
  type ExtensionInfo, type ExtensionScope, type ExtensionState, type Project,
} from "@covey/protocol";
import { EngineError } from "./engine.js";
import type { Db } from "./db.js";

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

/** What the manifest says, as far as this covey reads it. */
export interface Manifest { secrets: string[]; unsupported: string[] }

/** Manifest keys a later step runs. Declared today, they run nothing, and the approval says so. */
const LATER_KEYS = ["sources", "rules", "forge", "panels"];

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
  const unsupported = LATER_KEYS.filter((k) => k in o || [...files.keys()].some((f) => f === k || f.startsWith(`${k}/`) || f === `${k}.json`));
  return { secrets: secrets as string[], unsupported };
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

  constructor(private db: Db, readonly root: string, private log: (msg: string) => void = () => {}) {}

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
    const base = { name: r.name, scope: r.scope, rev: r.rev, approvedHash: r.approvedHash };
    if ("error" in read) return { read: null, info: { ...base, hash: null, state: "invalid", reason: read.error, skills: [], secrets: [], unsupported: [] } };
    const manifest = readManifest(r.name, read.files);
    if ("error" in manifest) return { read: null, info: { ...base, hash: read.hash, state: "invalid", reason: manifest.error, skills: [], secrets: [], unsupported: [] } };
    const [state, reason] = this.stateOf(r, read);
    return { read, info: { ...base, hash: read.hash, state, ...(reason ? { reason } : {}), skills: skillsOf(read.files), ...manifest } };
  }

  private stateOf(r: ExtensionRecord, read: ExtensionFiles): [ExtensionState, string?] {
    if (!r.approvedHash) return ["unapproved"];
    if (r.approvedHash === read.hash && sameScope(r.approvedScope, r.scope)) return ["approved"];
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
      });
      return this.get(name);
    });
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
    if (info.secrets.length) parts.push(`it names the secrets ${info.secrets.join(", ")}, which this version of covey does not give to anything`);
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

  /** Forget the record and take the directory away, at `rev`. */
  remove(name: string, rev: number): void {
    const r = this.db.getExtension(name);
    if (!r) throw new EngineError("not_found", `this machine holds no extension named ${name}`);
    this.checkRev(name, r, rev);
    this.db.deleteExtension(name);
    rmSync(this.dirOf(name), { recursive: true, force: true });
    for (const k of this.told.keys()) if (k.endsWith(`:${name}`)) this.told.delete(k);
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
        const text = `The extension ${r.name} is suspended and gives this session nothing: ${info.reason}. A person must approve it again (\`covey admin extension approve ${r.name}\` in the covey chat).`;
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
    // A built copy is reused only when it is exactly that. It lies in the same
    // tree as the extension and the same user can write to it, so a copy that
    // was edited, or that holds one file more, is thrown away and built again.
    if (this.holds(dir, want)) return dir;
    const tmp = `${dir}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    for (const [rel, data] of want) { mkdirSync(dirname(join(tmp, rel)), { recursive: true }); writeFileSync(join(tmp, rel), data); }
    rmSync(dir, { recursive: true, force: true });
    try { renameSync(tmp, dir); } catch { rmSync(tmp, { recursive: true, force: true }); return null; }
    return dir;
  }

  /** Whether `dir` holds exactly these files with exactly these bytes. */
  private holds(dir: string, want: Map<string, Buffer>): boolean {
    const have = readExtensionFiles(dir);
    if ("error" in have || have.files.size !== want.size) return false;
    return [...want].every(([f, b]) => have.files.get(f)?.equals(b));
  }
}
