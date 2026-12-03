/**
 * `covey admin`: the admin tier, from the covey chat's shell (#247).
 *
 * The covey chat is the thread where the reader talks to covey about covey as
 * a whole, so its agent makes and puts away projects and threads, sends a
 * message to a thread, and sets models and secrets. Each verb here is
 * one ordinary command a client already sends; what this adds is the gate.
 *
 * The daemon gives the chat's session a key (`COVEY_ADMIN_KEY`) and gives it
 * to no other session. This command hands the key back at `hello`, and the
 * daemon accepts it over loopback alone. An ordinary thread has no key, so
 * the daemon refuses it by name — the refusal is the daemon's, never this
 * file's, because a check here is a check a program could skip.
 *
 * A delete waits on the reader: the daemon puts an approval in the chat's
 * conversation and answers when the reader does.
 *
 * Everything here acts on this machine, the one the chat runs on. Another
 * machine's daemon holds its own key and has never heard of this one.
 *
 * `parseAdminArgs` and `adminCommands` are pure, so a test proves what each
 * spelling sends without a daemon.
 */
import { readFileSync } from "node:fs";
import { PROTOCOL_VERSION, isChatProject, secretKeyError, type Command, type Project, type Thread } from "@covey/protocol";
import { openRpc, type LoopOutcome, type Rpc } from "./loop.js";

/** The name this command gives at `hello`. The daemon records it on what the chat makes. */
export const ADMIN_CLIENT = "covey chat";

/** Where a model or a secret goes. */
export type AdminScope = { project: string } | { thread: string } | { machine: true };

/** What one `covey admin …` asks for. Projects and threads are named as the agent typed them. */
export type AdminRequest =
  | { kind: "projects" }
  | { kind: "project.create"; local?: string; url?: string; base?: string; title?: string }
  | { kind: "project.archive"; project: string; archived: boolean }
  | { kind: "project.rename"; project: string; title: string }
  | { kind: "project.delete"; project: string }
  | { kind: "thread.create"; project: string; title?: string; text?: string; model?: string; agent?: string }
  | { kind: "thread.send"; thread: string; text: string }
  | { kind: "thread.rename"; thread: string; title: string }
  | { kind: "thread.archive"; thread: string; archived: boolean }
  | { kind: "thread.delete"; thread: string }
  | { kind: "model"; model: string | null; scope: AdminScope }
  | { kind: "secret"; key: string; value: string | null; scope: { project: string } | { thread: string } };

export const ADMIN_USAGE = `From the covey chat only. Each acts on this machine; a project or a thread is named
by as much of its id as names one, or a project by its title.

  covey admin projects       every project on this machine, with its id
  covey admin project create --local <name> [--title T]
  covey admin project create --url <url> [--base <branch>] [--title T]
                             a local project, or a clone of a repository
  covey admin project rename <project> <title>
  covey admin project archive|unarchive <project>
  covey admin project delete <project>
                             asks the reader first, in this conversation
  covey admin thread create <project> [--title T] [--model M] [--agent A] [--text "…" | --text-file F]
                             a new thread; --text sends it its first message
  covey admin thread send <thread> --text "…" | --text-file F
  covey admin thread rename <thread> <title>
  covey admin thread archive|unarchive <thread>
  covey admin thread delete <thread>
                             asks the reader first, in this conversation
  covey admin model <model>|default --project P | --thread T | --machine
                             default takes the choice back, so the next wider one decides
  covey admin secret set <NAME> --project P | --thread T  --from-env VAR | --stdin
  covey admin secret unset <NAME> --project P | --thread T
                             the value comes from a variable or from stdin, and never from
                             the command line, which the transcript keeps

A list of what every thread of the fleet is doing is \`covey threads --fleet\`.`;

/** The flags that take a value, and the words that stand alone. */
const VALUE_FLAGS = new Set(["--local", "--url", "--base", "--title", "--text", "--text-file", "--model", "--project", "--thread", "--from-env", "--port", "--agent"]);
const BARE_FLAGS = new Set(["--machine", "--stdin"]);

/** Split the words after `covey admin` into positional words and flags. */
function readWords(argv: string[]): { words: string[]; flags: Map<string, string | true> } | { error: string } {
  const words: string[] = [];
  const flags = new Map<string, string | true>();
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]!;
    if (BARE_FLAGS.has(w)) { flags.set(w, true); continue; }
    if (VALUE_FLAGS.has(w)) {
      const v = rest[++i];
      if (v === undefined) return { error: `${w} needs a value` };
      flags.set(w, v);
      continue;
    }
    if (w.startsWith("--")) return { error: `covey admin does not know ${w}` };
    words.push(w);
  }
  return { words, flags };
}

/** `--text` or the contents of `--text-file`, when either was given. */
function textOf(flags: Map<string, string | true>, read: (f: string) => string): string | undefined | { error: string } {
  const file = flags.get("--text-file");
  if (typeof file === "string") {
    try { return read(file); } catch (e) { return { error: `could not read --text-file ${file}: ${said(e)}` }; }
  }
  const text = flags.get("--text");
  return typeof text === "string" ? text : undefined;
}

/** What a thrown thing says. */
function said(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A string flag, or undefined. */
function str(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

/**
 * Read `covey admin …`. An error is a sentence for the shell, never a throw.
 * `stdin` and `env` are passed in so a test reads no real ones.
 */
export function parseAdminArgs(
  argv: string[],
  io: { readFile?: (f: string) => string; stdin?: () => string; env?: NodeJS.ProcessEnv } = {},
): { request: AdminRequest } | { error: string } {
  const read = readWords(argv);
  if ("error" in read) return read;
  const { words, flags } = read;
  const [noun, verb, a, b] = words;
  if (noun === "projects" && words.length === 1) return { request: { kind: "projects" } };
  if (noun === "project") return parseProject(verb, a, b, flags);
  if (noun === "thread") return parseThread(verb, a, b, flags, io.readFile ?? ((f) => readFileSync(f, "utf8")));
  if (noun === "model") return parseModel(verb, flags);
  if (noun === "secret") return parseSecret(verb, a, flags, io);
  return { error: noun ? `covey admin does not know ${noun}` : "covey admin needs a command" };
}

function parseProject(verb: string | undefined, a: string | undefined, b: string | undefined, flags: Map<string, string | true>): { request: AdminRequest } | { error: string } {
  if (verb === "create") {
    const local = str(flags, "--local");
    const url = str(flags, "--url");
    if (!local === !url) return { error: "covey admin project create needs one of --local <name> or --url <url>" };
    const title = str(flags, "--title");
    const base = str(flags, "--base");
    if (local && base) return { error: "--base names the branch of a repository, and a local project has none" };
    return { request: { kind: "project.create", ...(local ? { local } : { url: url! }), ...(base ? { base } : {}), ...(title ? { title } : {}) } };
  }
  if (!a) return { error: `covey admin project ${verb ?? ""} needs a project: its title, or as much of its id as names it`.replace("  ", " ") };
  if (verb === "archive" || verb === "unarchive") return { request: { kind: "project.archive", project: a, archived: verb === "archive" } };
  if (verb === "delete") return { request: { kind: "project.delete", project: a } };
  if (verb === "rename") return b ? { request: { kind: "project.rename", project: a, title: b } } : { error: "covey admin project rename needs the new title after the project" };
  return { error: `covey admin project does not know ${verb}` };
}

function parseThread(
  verb: string | undefined, a: string | undefined, b: string | undefined,
  flags: Map<string, string | true>, readFile: (f: string) => string,
): { request: AdminRequest } | { error: string } {
  if (!a) return { error: `covey admin thread ${verb ?? ""} needs ${verb === "create" ? "a project" : "a thread"}`.replace("  ", " ") };
  const text = textOf(flags, readFile);
  if (typeof text === "object") return text;
  if (verb === "create") {
    const title = str(flags, "--title");
    const model = str(flags, "--model");
    const agent = str(flags, "--agent");
    return { request: { kind: "thread.create", project: a, ...(title ? { title } : {}), ...(text ? { text } : {}), ...(model ? { model } : {}), ...(agent ? { agent } : {}) } };
  }
  if (verb === "send") return text ? { request: { kind: "thread.send", thread: a, text } } : { error: "covey admin thread send needs --text \"…\" or --text-file F" };
  if (verb === "rename") return b ? { request: { kind: "thread.rename", thread: a, title: b } } : { error: "covey admin thread rename needs the new title after the thread" };
  if (verb === "archive" || verb === "unarchive") return { request: { kind: "thread.archive", thread: a, archived: verb === "archive" } };
  if (verb === "delete") return { request: { kind: "thread.delete", thread: a } };
  return { error: `covey admin thread does not know ${verb}` };
}

/** `--project P`, `--thread T` or `--machine`: exactly one. */
function scopeOf(flags: Map<string, string | true>, machine: boolean): AdminScope | { error: string } {
  const project = str(flags, "--project");
  const thread = str(flags, "--thread");
  const all = flags.has("--machine");
  const named = [project, thread, all || undefined].filter((x) => x !== undefined).length;
  const choices = machine ? "--project P, --thread T or --machine" : "--project P or --thread T";
  if (named !== 1 || (all && !machine)) return { error: `say where it goes, with one of ${choices}` };
  return project ? { project } : thread ? { thread } : { machine: true };
}

function parseModel(model: string | undefined, flags: Map<string, string | true>): { request: AdminRequest } | { error: string } {
  if (!model) return { error: "covey admin model needs a model, or default" };
  const scope = scopeOf(flags, true);
  if ("error" in scope) return scope;
  return { request: { kind: "model", model: model === "default" ? null : model, scope } };
}

function parseSecret(
  verb: string | undefined, key: string | undefined, flags: Map<string, string | true>,
  io: { stdin?: () => string; env?: NodeJS.ProcessEnv },
): { request: AdminRequest } | { error: string } {
  if (verb !== "set" && verb !== "unset") return { error: "covey admin secret takes set or unset" };
  if (!key) return { error: `covey admin secret ${verb} needs a name` };
  const bad = secretKeyError(key);
  if (bad) return { error: bad };
  const scope = scopeOf(flags, false);
  if ("error" in scope) return scope;
  if ("machine" in scope) return { error: "a secret belongs to a project or a thread" };
  if (verb === "unset") return { request: { kind: "secret", key, value: null, scope } };
  const from = str(flags, "--from-env");
  if (!from === !flags.has("--stdin")) return { error: "covey admin secret set reads the value from --from-env VAR or --stdin, and never from the command line" };
  const value = from ? (io.env ?? process.env)[from] : (io.stdin ?? (() => readFileSync(0, "utf8")))().replace(/\r?\n$/, "");
  if (value === undefined) return { error: `${from} is not set in this environment` };
  if (value === "") return { error: "the value is empty: to take the name away, use covey admin secret unset" };
  return { request: { kind: "secret", key, value, scope } };
}

/** What the local daemon holds, for naming a project or a thread. */
export interface AdminSnapshot {
  projects: Project[];
  threads: Thread[];
}

/** The project a word names: an exact id, a title or a local name, or an id prefix that names one. */
export function findProject(snap: AdminSnapshot, word: string): Project | { error: string } {
  const want = word.toLowerCase();
  const mine = snap.projects.filter((p) => !isChatProject(p));
  const exact = mine.find((p) => p.id === word) ?? mine.filter((p) => p.title.toLowerCase() === want || p.localId === want || p.repositoryIdentity?.toLowerCase().endsWith(`/${want}`));
  if (!Array.isArray(exact)) return exact;
  const hits = exact.length ? exact : mine.filter((p) => p.id.startsWith(want));
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) return { error: `no project on this machine is called ${word}. Run \`covey admin projects\` for the list` };
  return { error: `${word} names ${hits.length} projects — ${hits.map((p) => `${p.title} (${p.id.slice(0, 8)})`).join(", ")}. Give more of the id` };
}

/** The thread a word names: an exact id, or an id prefix that names one. */
export function findThread(snap: AdminSnapshot, word: string): Thread | { error: string } {
  const want = word.toLowerCase();
  const exact = snap.threads.find((t) => t.id === want);
  if (exact) return exact;
  const hits = snap.threads.filter((t) => t.id.startsWith(want) && !t.movedTo);
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) return { error: `no thread on this machine starts with ${word}. \`covey threads --fleet\` lists them` };
  return { error: `${word} names ${hits.length} threads. Give more of the id` };
}

/** One command to send, and what to say once it went. */
export interface AdminStep {
  command: Command;
  done: string;
}

/**
 * The commands one request sends, in order, or why it cannot. Pure: `newId`
 * makes the ids a new thread and its first turn need.
 */
export function adminCommands(req: Exclude<AdminRequest, { kind: "projects" }>, snap: AdminSnapshot, newId: () => string): AdminStep[] | { error: string } {
  const project = (w: string) => findProject(snap, w);
  const thread = (w: string) => findThread(snap, w);
  switch (req.kind) {
    case "project.create": {
      const command: Command = req.local
        ? { type: "project.create", local: req.local, ...(req.title ? { title: req.title } : {}) }
        : { type: "project.create", url: req.url!, ...(req.base ? { baseBranch: req.base } : {}), ...(req.title ? { title: req.title } : {}) };
      return [{ command, done: `made the project ${req.title ?? req.local ?? req.url}` }];
    }
    case "project.archive": case "project.rename": case "project.delete": {
      const p = project(req.project);
      if ("error" in p) return p;
      if (req.kind === "project.rename") return [{ command: { type: "project.update", projectId: p.id, title: req.title }, done: `renamed ${p.title} to ${req.title}` }];
      if (req.kind === "project.delete") return [{ command: { type: "project.delete", projectId: p.id }, done: `deleted the project ${p.title}` }];
      return [{ command: { type: "project.archive", projectId: p.id, archived: req.archived }, done: `${req.archived ? "archived" : "brought back"} the project ${p.title}` }];
    }
    case "thread.create": {
      const p = project(req.project);
      if ("error" in p) return p;
      const threadId = newId();
      const steps: AdminStep[] = [{
        command: { type: "thread.create", projectId: p.id, threadId, sessionId: newId(), ...(req.title ? { title: req.title } : {}), ...(req.model ? { model: req.model } : {}), ...(req.agent ? { agent: req.agent } : {}) },
        done: `made the thread ${threadId.slice(0, 8)} in ${p.title}${req.agent ? ` on ${req.agent}` : ""}`,
      }];
      if (req.text) steps.push({ command: { type: "turn.send", threadId, turnId: newId(), text: req.text }, done: "and sent it its first message" });
      return steps;
    }
    default:
      return threadCommands(req, snap, newId, project, thread);
  }
}

/** The rest of `adminCommands`: a thread, a model or a secret. */
function threadCommands(
  req: Exclude<AdminRequest, { kind: "projects" | "project.create" | "project.archive" | "project.rename" | "project.delete" | "thread.create" }>,
  _snap: AdminSnapshot, newId: () => string,
  project: (w: string) => Project | { error: string }, thread: (w: string) => Thread | { error: string },
): AdminStep[] | { error: string } {
  if (req.kind === "model" || req.kind === "secret") {
    const target = "project" in req.scope ? project(req.scope.project) : "thread" in req.scope ? thread(req.scope.thread) : null;
    if (target && "error" in target) return target;
    if (req.kind === "secret") {
      const write = [{ key: req.key, value: req.value }];
      const said = `${req.value === null ? "took away" : "set"} ${req.key}`;
      return "projectId" in target!
        ? [{ command: { type: "thread.setSecrets", threadId: target!.id, secrets: write }, done: `${said} on the thread ${target!.id.slice(0, 8)}` }]
        : [{ command: { type: "project.setSecrets", projectId: target!.id, secrets: write }, done: `${said} on ${(target as Project).title}` }];
    }
    const name = req.model ?? "the default";
    if (!target) return [{ command: { type: "model.apply", scope: "machine", model: req.model }, done: `put ${name} on this machine` }];
    if ("projectId" in target) return [{ command: { type: "thread.setModel", threadId: target.id, model: req.model }, done: `put ${name} on the thread ${target.id.slice(0, 8)}` }];
    return [{ command: { type: "model.apply", scope: "project", projectId: target.id, model: req.model }, done: `put ${name} on ${target.title}` }];
  }
  const t = thread(req.thread);
  if ("error" in t) return t;
  const short = t.id.slice(0, 8);
  switch (req.kind) {
    case "thread.send": return [{ command: { type: "turn.send", threadId: t.id, turnId: newId(), text: req.text }, done: `sent ${short} the message` }];
    case "thread.rename": return [{ command: { type: "thread.rename", threadId: t.id, title: req.title }, done: `renamed ${short} to ${req.title}` }];
    case "thread.archive": return [{ command: { type: "thread.archive", threadId: t.id, archived: req.archived }, done: `${req.archived ? "archived" : "brought back"} ${short}` }];
    case "thread.delete": return [{ command: { type: "thread.delete", threadId: t.id }, done: `deleted the thread ${short} (${t.title})` }];
  }
}

/** The projects of this machine, as the agent reads them. */
export function renderProjects(snap: AdminSnapshot): string[] {
  const mine = snap.projects.filter((p) => !isChatProject(p));
  if (mine.length === 0) return ["no projects on this machine. Make one with `covey admin project create`"];
  return mine.map((p) => {
    const live = snap.threads.filter((t) => t.projectId === p.id && !t.archivedAt && !t.movedTo).length;
    const what = p.kind === "local" ? "local" : (p.repositoryIdentity ?? p.workspaceRoot);
    return `  ${p.id.slice(0, 8)}  ${p.title}  (${what}${p.baseBranch ? ` on ${p.baseBranch}` : ""}, ${live} live thread${live === 1 ? "" : "s"}${p.archivedAt ? ", archived" : ""})`;
  });
}

/** Ask the local daemon. Every failure is a sentence. */
export async function runAdmin(
  request: AdminRequest,
  env: { threadId: string | undefined; port: number; adminKey: string | undefined },
  connect: (url: string) => Promise<Rpc> = openRpc,
): Promise<LoopOutcome> {
  let rpc: Rpc;
  try {
    rpc = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${said(e)}`] };
  }
  try {
    await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: ADMIN_CLIENT, ...(env.threadId ? { threadId: env.threadId } : {}), ...(env.adminKey ? { adminKey: env.adminKey } : {}) });
    // Asked first, so a verb that only reads is refused in an ordinary thread
    // as a verb that writes is: the tier is the chat's, whatever the verb.
    await rpc.call("admin.check", {});
    const snap = (await rpc.call("shell.snapshot", {})) as AdminSnapshot;
    if (request.kind === "projects") return { ok: true, lines: renderProjects(snap) };
    const steps = adminCommands(request, snap, () => crypto.randomUUID());
    if ("error" in steps) return { ok: false, lines: [steps.error] };
    const said: string[] = [];
    for (const step of steps) {
      await rpc.call("admin.command", { command: step.command });
      said.push(step.done);
    }
    return { ok: true, lines: [said.join(", ")] };
  } catch (e) {
    return { ok: false, lines: [said(e)] };
  } finally {
    rpc.close();
  }
}
