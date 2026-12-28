/**
 * `covey files`: the shared folders of a thread, and the sync that carries
 * them to the other machines.
 *
 * A shared folder is a plain directory, so there is no command to read or to
 * write a file. `covey files` prints where the folders are, and `covey files
 * sync` brings two copies together.
 *
 * The CLI dials every machine itself, as `covey threads` does, because no
 * daemon dials a daemon. The rule of the sync is `syncShared` in
 * `@covey/client`; this module decides which machines take part:
 *
 * - the covey folder goes to every machine, in every fleet;
 * - the fleet folder goes to the machines of this fleet and to no other;
 * - a project's folder goes to the machines of this fleet that hold the
 *   project, and only when the caller names it, because it can be large.
 */
import { fleetKey, fleetOf, projectPool, syncShared, type SharedEnd, type SharedResult } from "@covey/client";
import { PROTOCOL_VERSION, type MachineInfo, type PeerMachine, type Project, type SharedFolder, type SharedRef, type SharedScope } from "@covey/protocol";
import { LOOP_CLIENT, openRpc, type LoopEnv, type LoopOutcome, type Rpc } from "./loop.js";
import { PEER_BUDGET_MS, olderDaemon, withToken } from "./threads.js";

export type FilesRequest = { kind: "list" } | { kind: "sync"; scopes: SharedScope[] };

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** How long one call of a sync may take. A machine that falls asleep in the middle must not hang the command. */
const CALL_BUDGET_MS = 60_000;

export const FILES_USAGE = `  covey files                the shared folders of this thread, with their paths: one for this
                             project, one for the fleet and one for all of covey. They are plain
                             folders outside git. Read and write them with your own tools
  covey files sync [--project] [--fleet] [--covey]
                             copy the changes to the other machines, and take theirs. With no
                             flag it syncs the fleet folder and the covey folder. A project's
                             folder can be large, so it goes only when you name it. When two
                             machines changed one file, both versions stay`;

/** Read `covey files …`. An error is a sentence for the shell, never a throw. */
export function parseFilesArgs(argv: string[]): { request: FilesRequest } | { error: string } {
  const words: string[] = [];
  const scopes = new Set<SharedScope>();
  for (let i = 1; i < argv.length; i++) {
    const w = argv[i]!;
    // `--thread` and `--port` are the caller's, so they are stepped over.
    if (w === "--thread" || w === "--port") { i++; continue; }
    if (w === "--project" || w === "--fleet" || w === "--covey") { scopes.add(w.slice(2) as SharedScope); continue; }
    if (w.startsWith("--")) return { error: `covey files does not know ${w}` };
    words.push(w);
  }
  const [sub, extra] = words;
  if (extra !== undefined) return { error: `covey files does not take ${extra}` };
  if (sub === "sync") return { request: { kind: "sync", scopes: scopes.size ? [...scopes] : ["fleet", "covey"] } };
  if (sub !== undefined && sub !== "list") return { error: `covey files does not know ${sub}: it takes \`sync\`, or nothing for the list` };
  if (scopes.size) return { error: "--project, --fleet and --covey go with `covey files sync`" };
  return { request: { kind: "list" } };
}

/** A machine that answered `hello`, for the length of one command. */
interface Peer { info: MachineInfo; rpc: Rpc; projects: Project[] }

export async function runFiles(request: FilesRequest, env: LoopEnv, opts: { connect?: (url: string) => Promise<Rpc>; budgetMs?: number } = {}): Promise<LoopOutcome> {
  const connect = opts.connect ?? openRpc;
  let here: Rpc;
  try {
    here = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${why(e)}`] };
  }
  const open: Rpc[] = [here];
  try {
    const hello = { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT };
    const info = (await here.call("hello", { ...hello, ...(env.threadId ? { threadId: env.threadId } : {}) })) as MachineInfo;
    const { folders } = (await here.call("shared.folders", env.threadId ? { threadId: env.threadId } : {})) as { folders: SharedFolder[] };
    if (request.kind === "list") return { ok: true, lines: renderFolders(folders) };

    const wanted = request.scopes.map((s) => folders.find((f) => f.scope === s));
    if (wanted.includes(undefined)) return { ok: false, lines: ["--project needs a covey thread: run it inside one (COVEY_THREAD_ID is set there), or pass --thread <id>"] };
    const snap = (await here.call("shell.snapshot", {})) as { projects: Project[] };
    const { peers, misses, alone } = await dialPeers(here, info, connect, opts.budgetMs ?? PEER_BUDGET_MS, open);
    const lines: string[] = [];
    let ok = true;
    for (const f of wanted as SharedFolder[]) {
      const others = peers.flatMap((p) => { const ref = refOn(p, f, info, snap.projects); return ref ? [endOf(p, ref)] : []; });
      const out = await syncFolder(endOf({ info, rpc: here }, refOf(f)), others);
      ok = ok && !out.failed;
      lines.push(...renderSync(f, out.results));
    }
    // A machine that did not answer is a line and not a failure: it catches
    // up at a later sync. The line must be there, or the copy reads as sent.
    lines.push(...misses.map((m) => `${m.name} did not answer (${m.why}), so it has none of this yet. Run the sync again when it is awake.`));
    if (alone) lines.push("This machine knows of no other machine, so there is nothing to sync with.");
    return { ok, lines };
  } catch (e) {
    return { ok: false, lines: [olderDaemon(why(e), "this machine")] };
  } finally {
    for (const r of open) r.close();
  }
}

const refOf = (f: SharedRef): SharedRef => ({ scope: f.scope, ...(f.projectId ? { projectId: f.projectId } : {}) });
const endOf = (p: { info: MachineInfo; rpc: Rpc }, ref: SharedRef): SharedEnd => ({ call: bounded(p.rpc, p.info.name), machineId: p.info.machineId, name: p.info.name, ref });

/** The same folder on `peer`, or null when `peer` takes no part in it. */
function refOn(peer: Peer, f: SharedFolder, info: MachineInfo, projects: Project[]): SharedRef | null {
  if (f.scope === "covey") return { scope: "covey" };
  // The machine owns its fleet, so its own answer draws the line.
  if (fleetKey(fleetOf(peer.info.settings?.fleet)) !== fleetKey(fleetOf(info.settings?.fleet))) return null;
  if (f.scope === "fleet") return { scope: "fleet" };
  const mine = projects.find((p) => p.id === f.projectId);
  const pool = mine ? projectPool(mine) : null;
  const theirs = pool === null ? undefined : peer.projects.find((p) => projectPool(p) === pool);
  return theirs ? { scope: "project", projectId: theirs.id } : null;
}

/** Dial every machine this one knows of, at the same time, each inside the budget. */
async function dialPeers(here: Rpc, info: MachineInfo, connect: (url: string) => Promise<Rpc>, budgetMs: number, open: Rpc[]): Promise<{ peers: Peer[]; misses: { name: string; why: string }[]; alone: boolean }> {
  const access = (await here.call("machine.access", {})) as { peers?: PeerMachine[] };
  const others = (access.peers ?? []).filter((p) => p.machineId !== info.machineId);
  const misses: { name: string; why: string }[] = [];
  const found = await Promise.all(others.map(async (p): Promise<Peer | null> => {
    let late = false;
    const dial = (async () => {
      const rpc = await connect(withToken(p.url, p.token));
      // The budget ran out first, so nothing else will close this socket.
      if (late) { rpc.close(); throw new Error("gave up"); }
      open.push(rpc);
      const theirs = (await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: LOOP_CLIENT })) as MachineInfo;
      const snap = (await rpc.call("shell.snapshot", {})) as { projects: Project[] };
      return { info: theirs, rpc, projects: snap.projects };
    })();
    try {
      return await within(dial, budgetMs);
    } catch (e) {
      late = true;
      misses.push({ name: p.name, why: why(e) });
      return null;
    }
  }));
  const seen = new Set([info.machineId]);
  const peers = found.filter((p): p is Peer => {
    if (!p || seen.has(p.info.machineId)) return false; // the same machine under a second address
    seen.add(p.info.machineId);
    return true;
  });
  return { peers, misses, alone: others.length === 0 };
}

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => {}); // the loser of the race still settles
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000}s`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

const bounded = (rpc: Rpc, machine: string): SharedEnd["call"] => async (method, params) => {
  try {
    return await within(rpc.call(method, params), CALL_BUDGET_MS);
  } catch (e) {
    throw new Error(olderDaemon(why(e), machine));
  }
};

type Synced = { machine: string } & ({ result: SharedResult } | { why: string });

/**
 * Sync one folder with each machine in turn. What the last machine gave is
 * news to the first one, so a second round follows when a later machine
 * changed this copy.
 */
async function syncFolder(here: SharedEnd, others: SharedEnd[]): Promise<{ results: Synced[]; failed: boolean }> {
  const results: Synced[] = [];
  const round = async (ends: SharedEnd[]): Promise<number> => {
    let last = -1;
    for (const [i, there] of ends.entries()) {
      try {
        const result = await syncShared(here, there);
        results.push({ machine: there.name, result });
        if (result.taken.length + result.deletedHere.length + result.conflicts.length) last = i;
      } catch (e) {
        results.push({ machine: there.name, why: why(e) });
      }
    }
    return last;
  };
  const last = await round(others);
  if (last > 0) await round(others.slice(0, last));
  return { results, failed: results.some((r) => "why" in r || r.result.failed.length > 0 || r.result.unrecorded !== undefined) };
}

const title = (f: SharedFolder) => f.scope === "covey" ? "All of covey" : f.scope === "fleet" ? `Fleet ${f.name}` : `Project ${f.name}`;

function renderFolders(folders: SharedFolder[]): string[] {
  return [
    ...folders.flatMap((f) => [`${title(f)}: ${f.files} file${f.files === 1 ? "" : "s"}`, `  ${f.path}`]),
    "Read and write them with your own tools. After a change to the fleet folder or the covey folder, run `covey files sync`.",
  ];
}

/** What a sync did, one line for each act on each machine. Pure. */
export function renderSync(f: SharedFolder, results: Synced[]): string[] {
  const lines = [title(f)];
  if (results.length === 0) return [...lines, "  no other machine that answered shares this folder"];
  const skipped = new Map<string, string>();
  for (const r of results) {
    if ("why" in r) { lines.push(`  ${r.machine}: the sync stopped: ${r.why}`); continue; }
    const x = r.result;
    const acts = [
      ...act("sent", x.sent), ...act("took", x.taken),
      ...act("deleted there", x.deletedThere), ...act("deleted here", x.deletedHere),
    ];
    lines.push(`  ${r.machine}: ${acts.length ? acts.join("; ") : x.conflicts.length || x.failed.length ? "see below" : "already the same"}`);
    for (const c of x.conflicts) lines.push(`    ${c.path} changed on both machines. ${r.machine}'s version is now ${c.copy}, on both. Merge the two, delete the copy, and sync again.`);
    for (const e of x.failed) lines.push(`    ${e.path} did not go: ${e.why}`);
    if (x.unrecorded) lines.push(`    The files went, but this sync was not recorded: ${x.unrecorded}. Run the sync again.`);
    for (const s of x.skipped) skipped.set(s.path, s.why);
  }
  for (const [path, why] of skipped) lines.push(`  left out: ${path}: ${why}`);
  return lines;
}

/** `sent a.md, b.md and 9 more`: the names, up to a length that one reads. */
function act(verb: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const shown = paths.slice(0, 8).join(", ");
  return [`${verb} ${shown}${paths.length > 8 ? ` and ${paths.length - 8} more` : ""}`];
}
