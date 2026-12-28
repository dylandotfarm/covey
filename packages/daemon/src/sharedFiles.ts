/**
 * The shared folders of this machine.
 *
 * A thread of a repository works in its own worktree, so a file that git must
 * not hold reached no other thread. A shared folder is a plain directory
 * outside every repository. There are three: one for each project, one for the
 * machine's fleet, and one for all of covey. A session reads and writes them
 * with its own tools, at the paths in its environment.
 *
 * Each machine holds its own copy. `covey files sync` compares two copies and
 * carries the difference, and this module is one end of that: it lists the
 * files with their hashes, reads one, and writes one. No daemon dials a daemon
 * for it. The rule of the sync is `sharedSync.ts` in `@covey/client`.
 *
 * Three rules protect the files.
 *
 * - A write names the hash that the caller read, and a file that changed since
 *   is refused. So a sync never replaces an edit that it did not see.
 * - A path from the wire never leaves the folder, and a link is never
 *   followed, or a write could land anywhere on the machine.
 * - A folder that is not the one covey marked forgets what it agreed with
 *   every peer. Without that, an empty new folder reads as "every file was
 *   deleted", and the next sync deletes the files of the other machines. The
 *   mark is a file with a random id, and not the absence of the folder,
 *   because a session holds the path and may make the folder again itself.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fleetKey, fleetOf } from "@covey/client";
import { MAX_SHARED_FILES, MAX_SHARED_FILE_BYTES, type Project, type SharedFile, type SharedFolder, type SharedManifest, type SharedRef } from "@covey/protocol";
import type { Db } from "./db.js";

/** The environment names a session and a reader's shell get, one for each scope. */
export const SHARED_ENV = { project: "COVEY_FILES_PROJECT", fleet: "COVEY_FILES_FLEET", covey: "COVEY_FILES_COVEY" } as const;

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A file that a write of covey has not finished. A listing leaves it out. */
const PART = ".covey-part-";

/** The file that says which folder this is. It stays on its machine. */
const MARK = ".covey-folder";

export class SharedFilesError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Why `path` cannot name a file of a shared folder, or null when it can. */
export function sharedPathError(path: string): string | null {
  const parts = path.split("/");
  const bad = path === "" || /[\\\0]/.test(path) || parts.some((p) => p === "" || p === "." || p === ".." || p === ".git" || p === MARK || p.startsWith(PART));
  return bad ? `${JSON.stringify(path)} is not a path of a file in a shared folder` : null;
}

/** One directory name for a fleet. Two fleets never share one, and none leaves `fleets/`. */
function fleetDirName(fleet: string): string {
  return encodeURIComponent(fleetKey(fleet)).replace(/^\./, "%2E");
}

const hashOf = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export class SharedFiles {
  constructor(private db: Db, private root: string, private fleet: () => string | null | undefined) {}

  /** The folder of `ref`, made and marked when it is not the one that covey marked before. */
  folder(ref: SharedRef): SharedFolder & { key: string; id: string } {
    const { key, name, path, projectId } = this.locate(ref);
    // The id is a record of the folder with no peer.
    let id = this.db.sharedAgreed(key, "").id ?? "";
    if (!id || readMark(path) !== id) {
      id = randomUUID();
      mkdirSync(path, { recursive: true, mode: 0o700 });
      // Forget first: a stop between the two steps then costs a copy and never a file.
      this.db.forgetSharedAgreed(key);
      rmSync(join(path, MARK), { recursive: true, force: true });
      writeFileSync(join(path, MARK), `${id}\n`);
      this.db.putSharedAgreed(key, "", { id });
    }
    return { scope: ref.scope, ...(projectId ? { projectId } : {}), key, id, name, path, files: 0 };
  }

  private state(f: { key: string; id: string }, agreed: Record<string, string>): string {
    return hashOf(Buffer.from(f.id + JSON.stringify(agreed)));
  }

  private locate(ref: SharedRef): { key: string; name: string; path: string; projectId?: string } {
    if (ref.scope === "covey") return { key: "covey", name: "", path: join(this.root, "covey") };
    if (ref.scope === "fleet") {
      const name = fleetOf(this.fleet());
      return { key: `fleet:${fleetKey(name)}`, name, path: join(this.root, "fleets", fleetDirName(name)) };
    }
    if (ref.scope !== "project") throw new SharedFilesError("bad_request", `${JSON.stringify(ref.scope)} is not a shared folder: use project, fleet or covey`);
    // The id and not the repository: a local project that becomes a
    // repository, and a rename, both keep their folder.
    const own = this.db.getProject(ref.projectId ?? "");
    // The chat about a project shares the folder of that project, or it could
    // not read what the project's threads wrote down.
    const p = own?.chatOf ? this.db.getProject(own.chatOf) ?? own : own;
    if (!p) throw new SharedFilesError("not_found", "that project is not on this machine");
    return { projectId: p.id, key: `project:${p.id}`, name: p.title, path: join(this.root, "projects", p.id) };
  }

  /** The three folders of a thread's project, for its environment and its note. */
  forProject(p: Pick<Project, "id">): SharedFolder[] {
    return [this.folder({ scope: "project", projectId: p.id }), this.folder({ scope: "fleet" }), this.folder({ scope: "covey" })];
  }

  /** The folders with their counts, for `covey files`. */
  async list(projectId: string | null): Promise<SharedFolder[]> {
    const refs: SharedRef[] = [...(projectId ? [{ scope: "project" as const, projectId }] : []), { scope: "fleet" }, { scope: "covey" }];
    return Promise.all(refs.map(async (ref) => {
      const { key: _key, id: _id, ...f } = this.folder(ref);
      const found = await walk(f.path);
      return { ...f, files: found.files.length };
    }));
  }

  async manifest(ref: SharedRef, peer: string): Promise<SharedManifest> {
    const f = this.folder(ref);
    // The record comes before the files. If another sync ends in between, the
    // record is old, and an old record only makes covey copy. A new record
    // beside an old list would read a file that just arrived as deleted.
    const agreed = this.db.sharedAgreed(f.key, peer);
    const { files, skipped } = await walk(f.path);
    if (skipped.some((s) => s.path === "")) throw new SharedFilesError("bad_path", `${f.path} is itself a git repository, and a sync copies none. Move the repository into a directory of its own there`);
    if (files.length > MAX_SHARED_FILES) throw new SharedFilesError("too_large", `${f.path} holds ${files.length} files, and a sync carries ${MAX_SHARED_FILES} at most`);
    const out: SharedFile[] = [];
    for (const path of files) {
      try {
        const bytes = await readFile(join(f.path, path));
        out.push({ path, hash: hashOf(bytes), size: bytes.length });
      } catch (e) {
        // A file that cannot be read is not a deleted file. Say which it is.
        skipped.push({ path, why: `covey could not read it: ${(e as NodeJS.ErrnoException).code ?? why(e)}` });
      }
    }
    if (this.folder(ref).id !== f.id) throw new SharedFilesError("changed", `${f.path} was made again while covey read it. Run the sync again`);
    return { files: out, skipped, agreed, state: this.state(f, agreed) };
  }

  read(ref: SharedRef, path: string): { bytes: string; hash: string; executable: boolean } {
    const target = this.target(ref, path);
    const st = statOf(target);
    if (!st) throw new SharedFilesError("not_found", `${path} is not in the shared folder`);
    if (!st.isFile()) throw new SharedFilesError("bad_path", `${path} is not a file`);
    if (st.size > MAX_SHARED_FILE_BYTES) throw new SharedFilesError("too_large", tooLarge(st.size));
    const bytes = readFileSync(target);
    return { bytes: bytes.toString("base64"), hash: hashOf(bytes), executable: (st.mode & 0o100) !== 0 };
  }

  /** Write or delete one file, when it is still the one that the caller read. */
  write(ref: SharedRef, w: { path: string; bytes: string | null; executable?: boolean; expect: string | null }): void {
    const target = this.target(ref, w.path);
    const st = statOf(target);
    if (st && !st.isFile()) throw new SharedFilesError("bad_path", `${w.path} is not a file on this machine`);
    const now = st ? hashOf(readFileSync(target)) : null;
    if (now !== w.expect) throw new SharedFilesError("changed", `${w.path} changed while covey copied it`);
    if (w.bytes === null) {
      rmSync(target, { force: true });
      this.prune(this.folder(ref).path, dirname(target));
      return;
    }
    const data = Buffer.from(w.bytes, "base64");
    if (data.length > MAX_SHARED_FILE_BYTES) throw new SharedFilesError("too_large", tooLarge(data.length));
    mkdirSync(dirname(target), { recursive: true });
    const part = join(dirname(target), `${PART}${randomUUID()}`);
    try {
      writeFileSync(part, data);
      if (w.executable) chmodSync(part, 0o755);
      renameSync(part, target);
    } catch (e) {
      rmSync(part, { force: true });
      throw e;
    }
  }

  agree(ref: SharedRef, peer: string, agreed: Record<string, string>, state: string): void {
    const f = this.folder(ref);
    if (this.state(f, this.db.sharedAgreed(f.key, peer)) !== state) throw new SharedFilesError("changed", "another sync of this folder ended first, or the folder was made again");
    this.db.putSharedAgreed(f.key, peer, agreed);
  }

  /** The absolute path of one file, with no link on the way to it. */
  private target(ref: SharedRef, path: string): string {
    const bad = sharedPathError(path);
    if (bad) throw new SharedFilesError("bad_path", bad);
    let at = this.folder(ref).path;
    const parts = path.split("/");
    for (const [i, part] of parts.entries()) {
      at = join(at, part);
      const st = statOf(at);
      if (st?.isSymbolicLink()) throw new SharedFilesError("bad_path", `${path} goes through a link, and covey follows no link in a shared folder`);
      if (st && i < parts.length - 1 && !st.isDirectory()) throw new SharedFilesError("bad_path", `${parts.slice(0, i + 1).join("/")} is a file on this machine, so ${path} cannot be written`);
    }
    return at;
  }

  /** Remove the directories that a delete left empty, up to the folder itself. */
  private prune(root: string, dir: string): void {
    for (let d = dir; d !== root && d.startsWith(root); d = dirname(d)) {
      try { rmdirSync(d); } catch { return; }
    }
  }
}

const tooLarge = (size: number) => `it weighs ${size} bytes, and a sync carries ${MAX_SHARED_FILE_BYTES} at most for one file`;

function readMark(folder: string): string | null {
  try { return readFileSync(join(folder, MARK), "utf8").trim(); } catch { return null; }
}

function statOf(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

/**
 * Every file under `root` that a sync can carry, and what it cannot carry. The
 * second list matters as much: a file that is left out with no word reads as
 * deleted, and the sync then deletes it on the other machine.
 */
async function walk(root: string): Promise<{ files: string[]; skipped: { path: string; why: string }[] }> {
  const files: string[] = [];
  const skipped: { path: string; why: string }[] = [];
  const visit = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch (e) {
      if (!dir) throw e;
      skipped.push({ path: dir, why: `covey could not read it: ${(e as NodeJS.ErrnoException).code ?? why(e)}` });
      return;
    }
    // A repository goes as one thing or not at all. Its working files without
    // its history are a broken copy, and they would replace those of a clone.
    if (entries.some((e) => e.name === ".git")) {
      skipped.push({ path: dir, why: "it is a git repository, which a sync does not copy" });
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (e.name.startsWith(PART) || e.name === ".DS_Store" || path === MARK) continue;
      if (e.name.includes("\\")) skipped.push({ path, why: "its name holds a backslash" });
      else if (e.isDirectory()) await visit(path);
      else if (!e.isFile()) skipped.push({ path, why: e.isSymbolicLink() ? "it is a link" : "it is not an ordinary file" });
      else {
        const size = statOf(join(root, path))?.size ?? 0;
        if (size > MAX_SHARED_FILE_BYTES) skipped.push({ path, why: tooLarge(size) });
        else files.push(path);
      }
    }
  };
  await visit("");
  return { files, skipped };
}

/** The environment of the folders, for a session and for a reader's shell. */
export function sharedEnv(folders: SharedFolder[]): Record<string, string> {
  return Object.fromEntries(folders.map((f) => [SHARED_ENV[f.scope], f.path]));
}
