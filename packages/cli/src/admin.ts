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
 * A verb acts on the machine the chat runs on, or with `--on <machine>` on
 * another machine that the chat reaches: any fleet for the covey chat, one
 * fleet for a fleet chat, and the machines of one project for a project chat
 * (`adminReach.ts`). The work must not stop at the machine a chat runs on. No daemon
 * dials another for this: the CLI is a client, as it is for `covey threads`,
 * so it asks its own daemon for the fleet (`machine.access`) and dials the
 * machine it was told to. Two rules hold that route:
 *
 *  - **The tier is still asked here first.** `admin.check` on this machine
 *    decides whether the command runs at all, so an ordinary thread is refused
 *    by name for `--on` as it is without it. The other machine sees an
 *    ordinary client with the fleet's token — which may already send every
 *    command there, so the key would gate nothing that it does not.
 *  - **A delete is asked here.** The reader is in this conversation, so the
 *    approval goes in it (`admin.ask`), and the delete goes to the other
 *    machine only once the reader says yes.
 *
 * `parseAdminArgs` and `adminCommands` are pure, so a test proves what each
 * spelling sends without a daemon.
 */
import { readFileSync } from "node:fs";
import { everyFleet, readReach, reachError, withinReach } from "./adminReach.js";
import { describeDestructive, fleetKey, fleetOf, parseCheckInEvery } from "@covey/client";
import type { CheckInEvery } from "@covey/protocol";
import {
  ADMIN_DESTRUCTIVE, DECISION_PROVIDERS, DECISION_THRESHOLD_DEFAULT, DECISION_THRESHOLD_MIN, decisionThresholdOf, PROTOCOL_VERSION, isChatProject, secretKeyError,
  type Command, type DecisionPatch, type DecisionSettings, type MachineInfo, type PeerMachine, type Project, type Thread, type AdminReach,
} from "@covey/protocol";
import { EXTENSION_USAGE, parseExtension, runExtension, type ExtensionFleet, type ExtensionVerb } from "./adminExtension.js";
import { openRpc, type LoopOutcome, type Rpc } from "./loop.js";
import { PEER_BUDGET_MS, withToken } from "./threads.js";
import { copyProject, moveThread, type MoveSide } from "./adminMove.js";
import { runChatMove, type ChatWait } from "./adminChat.js";
import { rotateToken } from "./token.js";

/** The name this command gives at `hello`. The daemon records it on what the chat makes. */
export const ADMIN_CLIENT = "covey chat";

/** Where a model or a secret goes. */
export type AdminScope = { project: string } | { thread: string } | { machine: true };

/** What one `covey admin …` asks for. Projects and threads are named as the agent typed them. */
export type AdminRequest = (AdminVerb | ExtensionVerb) & {
  /** Another machine of the fleet to act on, by its name. Absent for this machine. */
  on?: string;
};

/** One verb of `covey admin`, wherever it acts. */
export type AdminVerb =
  | { kind: "projects" }
  | { kind: "machines" }
  | { kind: "project.create"; local?: string; url?: string; base?: string; title?: string }
  | { kind: "project.archive"; project: string; archived: boolean }
  | { kind: "project.rename"; project: string; title: string }
  | { kind: "project.delete"; project: string }
  | { kind: "thread.create"; project: string; title?: string; text?: string; model?: string; agent?: string; checkIn?: CheckInEvery }
  | { kind: "thread.send"; thread: string; text: string }
  | { kind: "thread.rename"; thread: string; title: string }
  | { kind: "thread.archive"; thread: string; archived: boolean }
  | { kind: "thread.delete"; thread: string }
  | { kind: "thread.move"; thread: string; to: string; project?: string }
  | { kind: "project.copy"; project: string; to: string }
  | { kind: "chat.move"; to: string; finish?: boolean; token?: string }
  | { kind: "model"; model: string | null; scope: AdminScope }
  | { kind: "secret"; key: string; value: string | null; scope: AdminScope }
  | { kind: "decisions"; set: DecisionPatch | null }
  | { kind: "token.rotate" };

export const ADMIN_USAGE = `From a chat only: the thread that the covey title row, a fleet row or a project row opens.
Each acts on this machine, or with --on <machine> on another one. The covey chat reaches the
machines of every fleet, a fleet chat those of its fleet, and a project chat its own project
alone, on each machine that holds it. A project or a thread is
named by as much of its id as names one, or a project by its title.

  covey admin machines       every machine this chat reaches, and whether it answers
  covey admin projects       every project on the machine, with its id
  covey admin project create --local <name> [--title T]
  covey admin project create --url <url> [--base <branch>] [--title T]
                             a local project, or a clone of a repository
  covey admin project rename <project> <title>
  covey admin project archive|unarchive <project>
  covey admin project delete <project>
                             asks the reader first, in this conversation
  covey admin thread create <project> [--title T] [--model M] [--agent A] [--check-in <time>|done|off] [--text "…" | --text-file F]
                             a new thread; --text sends it its first message
  covey admin thread send <thread> --text "…" | --text-file F
  covey admin thread rename <thread> <title>
  covey admin thread archive|unarchive <thread>
  covey admin thread delete <thread>
                             asks the reader first, in this conversation
  covey admin thread move <thread> --to <machine> [--project <project on that machine>]
                             asks the reader first, in this conversation. The source is this
                             machine, or the one --on names
  covey admin project copy <project> --to <machine>
                             the other machine joins the project's pool; nothing leaves this one
  covey admin chat move --to <machine>
                             moves this chat, with its files, to another machine of the fleet.
                             asks the reader first, and happens when this turn ends: end it
  covey admin model <model>|default --project P | --thread T | --machine
                             default takes the choice back, so the next wider one decides
  covey admin decisions off|[--provider P] [--base-url U] [--model M] [--secret NAME]
                         [--threshold 0.5-1]
                             the small decision model that covey decide asks. off clears it.
                             The key is a secret: covey admin secret set <NAME> --machine|--project P
  covey admin secret set <NAME> --project P | --thread T | --machine  --from-env VAR | --stdin
  covey admin secret unset <NAME> --project P | --thread T | --machine
                                  --machine is an extension's secret: its commands get it when the
                                  manifest names it, and no session's environment ever does
                             the value comes from a variable or from stdin, and never from
                             the command line, which the transcript keeps
  covey admin token rotate   give this machine a new token, and put it into the peer list of
                             every other machine. Asks the reader first. Prints no token

${EXTENSION_USAGE}

Put --on <machine> on any of the others to act on that machine: covey admin --on box projects.
A list of what every thread on those machines is doing is \`covey threads --fleet\`.`;

/** The flags that take a value, and the words that stand alone. */
const VALUE_FLAGS = new Set(["--fleet", "--rev", "--local", "--url", "--base", "--title", "--text", "--text-file", "--model", "--project", "--thread", "--from-env", "--to", "--port", "--on", "--agent", "--check-in", "--from", "--token", "--owner", "--provider", "--base-url", "--secret", "--threshold"]);
const BARE_FLAGS = new Set(["--machine", "--stdin", "--covey", "--finish"]);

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
  const verb = parseVerb(read.words, read.flags, io);
  if ("error" in verb) return verb;
  const owns = verb.request.kind === "extension" && verb.request.action === "owner";
  if (read.flags.has("--to") && !owns && !["thread.move", "project.copy", "chat.move"].includes(verb.request.kind)) return { error: "--to belongs to covey admin thread move, project copy, chat move and extension owner" };
  if ((read.flags.has("--finish") || read.flags.has("--token")) && verb.request.kind !== "chat.move") return { error: "--finish and --token belong to covey admin chat move" };
  const on = str(read.flags, "--on");
  if (on === undefined) return verb;
  if (verb.request.kind === "chat.move") return { error: "the covey chat moves from the machine it runs on, so covey admin chat move takes --to and no --on" };
  if (verb.request.kind === "machines") return { error: "covey admin machines lists every machine of the fleet, so it takes no --on" };
  if (verb.request.kind === "token.rotate") return { error: "a machine rotates its own token, from a connection on that machine, so covey admin token rotate takes no --on. Move the chat there, or ask the reader to run covey token rotate on it" };
  return { request: { ...verb.request, on } };
}

/** The verb, before `--on` says where it goes. */
function parseVerb(
  words: string[], flags: Map<string, string | true>,
  io: { readFile?: (f: string) => string; stdin?: () => string; env?: NodeJS.ProcessEnv },
): { request: AdminVerb | ExtensionVerb } | { error: string } {
  const [noun, verb, a, b] = words;
  if (noun === "projects" && words.length === 1) return { request: { kind: "projects" } };
  if (noun === "machines" && words.length === 1) return { request: { kind: "machines" } };
  if (noun === "project") return parseProject(verb, a, b, flags);
  if (noun === "chat") return parseChat(verb, flags);
  if (noun === "thread") return parseThread(verb, a, b, flags, io.readFile ?? ((f) => readFileSync(f, "utf8")));
  if (noun === "model") return parseModel(verb, flags);
  if (noun === "decisions") return parseDecisions(verb, flags);
  if (noun === "secret") return parseSecret(verb, a, flags, io);
  if (noun === "extension") return parseExtension(verb, a, flags);
  if (noun === "token") return verb === "rotate" && words.length === 2 ? { request: { kind: "token.rotate" } } : { error: "covey admin token takes rotate, and nothing after it" };
  if (noun === "extensions" && words.length === 1) return { request: { kind: "extension", action: "fleet" } };
  return { error: noun ? `covey admin does not know ${noun}` : "covey admin needs a command" };
}

function parseChat(verb: string | undefined, flags: Map<string, string | true>): { request: AdminVerb } | { error: string } {
  if (verb !== "move") return { error: `covey admin chat takes move, and not ${verb ?? "nothing"}` };
  const to = str(flags, "--to");
  if (!to) return { error: "covey admin chat move needs --to <machine>" };
  const token = str(flags, "--token");
  if (flags.has("--finish") && !token) return { error: "covey admin chat move --finish needs the --token that the reader's yes made. Run covey admin chat move --to <machine> and the reader is asked" };
  if (token && !flags.has("--finish")) return { error: "--token belongs to --finish, the background step of covey admin chat move" };
  return { request: { kind: "chat.move", to, ...(flags.has("--finish") ? { finish: true, token } : {}) } };
}

function parseProject(verb: string | undefined, a: string | undefined, b: string | undefined, flags: Map<string, string | true>): { request: AdminVerb } | { error: string } {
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
  if (verb === "copy") { const to = str(flags, "--to"); return to ? { request: { kind: "project.copy", project: a, to } } : { error: "covey admin project copy needs --to <machine>" }; }
  if (verb === "rename") return b ? { request: { kind: "project.rename", project: a, title: b } } : { error: "covey admin project rename needs the new title after the project" };
  return { error: `covey admin project does not know ${verb}` };
}

function parseThread(
  verb: string | undefined, a: string | undefined, b: string | undefined,
  flags: Map<string, string | true>, readFile: (f: string) => string,
): { request: AdminVerb } | { error: string } {
  if (!a) return { error: `covey admin thread ${verb ?? ""} needs ${verb === "create" ? "a project" : "a thread"}`.replace("  ", " ") };
  const text = textOf(flags, readFile);
  if (typeof text === "object") return text;
  if (verb === "create") {
    const title = str(flags, "--title");
    const model = str(flags, "--model");
    const agent = str(flags, "--agent");
    const word = str(flags, "--check-in");
    const checkIn = word ? parseCheckInEvery(word) : null;
    if (checkIn && "error" in checkIn) return checkIn;
    return { request: { kind: "thread.create", project: a, ...(checkIn ? { checkIn: checkIn.every } : {}), ...(title ? { title } : {}), ...(text ? { text } : {}), ...(model ? { model } : {}), ...(agent ? { agent } : {}) } };
  }
  if (verb === "send") return text ? { request: { kind: "thread.send", thread: a, text } } : { error: "covey admin thread send needs --text \"…\" or --text-file F" };
  if (verb === "rename") return b ? { request: { kind: "thread.rename", thread: a, title: b } } : { error: "covey admin thread rename needs the new title after the thread" };
  if (verb === "archive" || verb === "unarchive") return { request: { kind: "thread.archive", thread: a, archived: verb === "archive" } };
  if (verb === "delete") return { request: { kind: "thread.delete", thread: a } };
  if (verb === "move") {
    const to = str(flags, "--to");
    const project = str(flags, "--project");
    return to ? { request: { kind: "thread.move", thread: a, to, ...(project ? { project } : {}) } } : { error: "covey admin thread move needs --to <machine>" };
  }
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

function parseModel(model: string | undefined, flags: Map<string, string | true>): { request: AdminVerb } | { error: string } {
  if (!model) return { error: "covey admin model needs a model, or default" };
  const scope = scopeOf(flags, true);
  if ("error" in scope) return scope;
  return { request: { kind: "model", model: model === "default" ? null : model, scope } };
}

/** `decisions off`, or the flags that change one or more fields. */
function parseDecisions(word: string | undefined, flags: Map<string, string | true>): { request: AdminVerb } | { error: string } {
  if (word === "off") return { request: { kind: "decisions", set: null } };
  if (word) return { error: "covey admin decisions takes off, or flags" };
  const set: DecisionPatch = {};
  const provider = str(flags, "--provider");
  if (provider !== undefined) {
    if (!(DECISION_PROVIDERS as readonly string[]).includes(provider)) return { error: `the provider is one of ${DECISION_PROVIDERS.join(", ")}` };
    set.provider = provider as DecisionSettings["provider"];
  }
  const base = str(flags, "--base-url"); if (base !== undefined) set.baseUrl = base;
  const model = str(flags, "--model"); if (model !== undefined) set.model = model;
  const secret = str(flags, "--secret");
  if (secret !== undefined) {
    const bad = secretKeyError(secret);
    if (bad) return { error: bad };
    set.secret = secret;
  }
  const threshold = str(flags, "--threshold");
  if (threshold !== undefined) {
    const t = threshold === "default" ? null : decisionThresholdOf(threshold.trim() === "" ? NaN : Number(threshold));
    if (t === null && threshold !== "default") return { error: `--threshold takes a number from ${DECISION_THRESHOLD_MIN} to 1, the lowest probability of the model's answer that covey acts on, or default (${DECISION_THRESHOLD_DEFAULT})` };
    set.threshold = t;
  }
  if (Object.keys(set).length === 0) return { error: "covey admin decisions needs off, or one of --provider, --base-url, --model, --secret, --threshold" };
  return { request: { kind: "decisions", set } };
}

function parseSecret(
  verb: string | undefined, key: string | undefined, flags: Map<string, string | true>,
  io: { stdin?: () => string; env?: NodeJS.ProcessEnv },
): { request: AdminVerb } | { error: string } {
  if (verb !== "set" && verb !== "unset") return { error: "covey admin secret takes set or unset" };
  if (!key) return { error: `covey admin secret ${verb} needs a name` };
  const bad = secretKeyError(key);
  if (bad) return { error: bad };
  const scope = scopeOf(flags, true);
  if ("error" in scope) return scope;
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
  /** The machine that holds them, when it is not the one the chat runs on. */
  machine?: string;
}

/**
 * Read a machine's projects and threads for the admin verbs. `name` is the
 * machine's name when it is not the one the chat runs on.
 *
 * The daemon's own `shell.snapshot` carries `machine` too, but as the whole
 * `MachineInfo` record. Keep only the two lists, or a line that names the
 * machine reads `[object Object]` (#292).
 */
export async function readSnapshot(rpc: Rpc, name?: string): Promise<AdminSnapshot> {
  const snap = (await rpc.call("shell.snapshot", {})) as { projects: Project[]; threads: Thread[] };
  return { projects: snap.projects, threads: snap.threads, ...(name ? { machine: name } : {}) };
}

/** Where a snapshot is, in words: "this machine", or the other machine's name. */
function placeOf(snap: AdminSnapshot): string {
  return typeof snap.machine === "string" ? snap.machine : "this machine";
}

/** The project a word names: an exact id, a title or a local name, or an id prefix that names one. */
export function findProject(snap: AdminSnapshot, word: string): Project | { error: string } {
  const want = word.toLowerCase();
  const mine = snap.projects.filter((p) => !isChatProject(p));
  const exact = mine.find((p) => p.id === word) ?? mine.filter((p) => p.title.toLowerCase() === want || p.localId === want || p.repositoryIdentity?.toLowerCase().endsWith(`/${want}`));
  if (!Array.isArray(exact)) return exact;
  const hits = exact.length ? exact : mine.filter((p) => p.id.startsWith(want));
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) return { error: `no project on ${placeOf(snap)} is called ${word}. Run \`covey admin${snap.machine ? ` --on ${snap.machine}` : ""} projects\` for the list` };
  return { error: `${word} names ${hits.length} projects — ${hits.map((p) => `${p.title} (${p.id.slice(0, 8)})`).join(", ")}. Give more of the id` };
}

/** The thread a word names: an exact id, or an id prefix that names one. */
export function findThread(snap: AdminSnapshot, word: string): Thread | { error: string } {
  const want = word.toLowerCase();
  const exact = snap.threads.find((t) => t.id === want);
  if (exact) return exact;
  const hits = snap.threads.filter((t) => t.id.startsWith(want) && !t.movedTo);
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) return { error: `no thread on ${placeOf(snap)} starts with ${word}. \`covey threads --fleet\` lists them, with the machine of each` };
  return { error: `${word} names ${hits.length} threads. Give more of the id` };
}

/** One command to send, and what to say once it went. */
export interface AdminStep {
  command: Command;
  done: string;
  /** True when `done` names the machine already, so `act` does not add "on <machine>" a second time. */
  placed?: boolean;
}

/**
 * The commands one request sends, in order, or why it cannot. Pure: `newId`
 * makes the ids a new thread and its first turn need.
 */
export function adminCommands(req: Exclude<AdminVerb, { kind: "projects" | "machines" | "thread.move" | "project.copy" | "chat.move" | "token.rotate" }>, snap: AdminSnapshot, newId: () => string): AdminStep[] | { error: string } {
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
        command: { type: "thread.create", projectId: p.id, threadId, sessionId: newId(), ...(req.title ? { title: req.title } : {}), ...(req.model ? { model: req.model } : {}), ...(req.agent ? { agent: req.agent } : {}), ...(req.checkIn !== undefined ? { checkIn: req.checkIn } : {}) },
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
  req: Exclude<AdminVerb, { kind: "projects" | "machines" | "thread.move" | "project.copy" | "chat.move" | "token.rotate" | "project.create" | "project.archive" | "project.rename" | "project.delete" | "thread.create" }>,
  _snap: AdminSnapshot, newId: () => string,
  project: (w: string) => Project | { error: string }, thread: (w: string) => Thread | { error: string },
): AdminStep[] | { error: string } {
  if (req.kind === "decisions") {
    const on = placeOf(_snap);
    return [{ command: { type: "machine.settings", decisions: req.set }, done: req.set === null ? `cleared the decision model on ${on}` : `changed the decision model on ${on}: ${Object.keys(req.set).join(", ")}`, placed: true }];
  }
  if (req.kind === "model" || req.kind === "secret") {
    const target = "project" in req.scope ? project(req.scope.project) : "thread" in req.scope ? thread(req.scope.thread) : null;
    if (target && "error" in target) return target;
    if (req.kind === "secret") {
      const write = [{ key: req.key, value: req.value }];
      const said = `${req.value === null ? "took away" : "set"} ${req.key}`;
      if (!target) return [{ command: { type: "machine.setSecrets", secrets: write }, done: `${said} on ${placeOf(_snap)}, for the commands of extensions that name it`, placed: true }];
      return "projectId" in target!
        ? [{ command: { type: "thread.setSecrets", threadId: target!.id, secrets: write }, done: `${said} on the thread ${target!.id.slice(0, 8)}` }]
        : [{ command: { type: "project.setSecrets", projectId: target!.id, secrets: write }, done: `${said} on ${(target as Project).title}` }];
    }
    const name = req.model ?? "the default";
    if (!target) return [{ command: { type: "model.apply", scope: "machine", model: req.model }, done: `put ${name} on ${placeOf(_snap)}`, placed: true }];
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
  if (mine.length === 0) return [`no projects on ${placeOf(snap)}. Make one with \`covey admin${snap.machine ? ` --on ${snap.machine}` : ""} project create\``];
  return mine.map((p) => {
    const live = snap.threads.filter((t) => t.projectId === p.id && !t.archivedAt && !t.movedTo).length;
    const what = p.kind === "local" ? "local" : (p.repositoryIdentity ?? p.workspaceRoot);
    return `  ${p.id.slice(0, 8)}  ${p.title}  (${what}${p.baseBranch ? ` on ${p.baseBranch}` : ""}, ${live} live thread${live === 1 ? "" : "s"}${p.archivedAt ? ", archived" : ""})`;
  });
}

/** The covey chat's environment, as `runAdmin` reads it. */
export interface AdminEnv {
  threadId: string | undefined;
  port: number;
  adminKey: string | undefined;
  /** Start `covey <args>` in the background, so it outlives this command. `covey admin chat move` uses it. */
  defer?: (args: string[]) => void;
}

/**
 * Ask the local daemon, and with `--on` the machine it names. Every failure is
 * a sentence.
 */
export async function runAdmin(
  request: AdminRequest,
  env: AdminEnv,
  connect: (url: string) => Promise<Rpc> = openRpc,
  budgetMs = PEER_BUDGET_MS,
  chatWait?: ChatWait,
): Promise<LoopOutcome> {
  let rpc: Rpc;
  try {
    rpc = await connect(`ws://127.0.0.1:${env.port}`);
  } catch (e) {
    return { ok: false, lines: [`no covey daemon answers on port ${env.port}: ${said(e)}`] };
  }
  const opened: Rpc[] = [];
  try {
    const info = (await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: ADMIN_CLIENT, ...(env.threadId ? { threadId: env.threadId } : {}), ...(env.adminKey ? { adminKey: env.adminKey } : {}) })) as MachineInfo;
    // Asked first, and asked here, so a verb that only reads is refused in an
    // ordinary thread as a verb that writes is, and `--on` is refused with it:
    // the tier is the chat's, whatever the verb and wherever it goes.
    const reach = await readReach(rpc);
    const outside = reachError(request, reach);
    if (outside) return { ok: false, lines: [outside] };
    const wide = everyFleet(reach);
    if (request.kind === "machines") return { ok: true, lines: renderMachines(info, await reachFleet(rpc, info, connect, budgetMs, opened, wide)) };
    if (request.kind === "token.rotate") return await rotateToken(rpc, info, { connect, budgetMs });
    if (request.kind === "chat.move") return await runChatMove(request, rpc, info, env, connect, budgetMs, opened, chatWait);
    if (request.kind === "extension") return await runExtension(request, rpc, extensionFleet(rpc, info, connect, budgetMs, opened, wide), request.on);
    const target = request.on ? await reachMachine(rpc, info, request.on, connect, budgetMs, opened, wide) : null;
    if (target && "error" in target) return { ok: false, lines: [target.error] };
    if (request.kind === "thread.move" || request.kind === "project.copy") return await across(request, { rpc, info, reach }, target, connect, budgetMs, opened);
    // The chat supervises what it makes on another machine too (#306): the
    // daemon there sends the thread's questions back here, to the chat.
    return await act(request, { rpc, reach }, target, env.threadId ? { machineId: info.machineId, threadId: env.threadId, ...(wide ? { everyFleet: true as const } : {}) } : undefined);
  } catch (e) {
    return { ok: false, lines: [said(e)] };
  } finally {
    rpc.close();
    for (const o of opened) o.close();
  }
}

/**
 * A verb that names two machines: where the thing is (this one, or `--on`) and
 * where it goes (`--to`). Both are read before anything is sent.
 */
async function across(
  request: Extract<AdminVerb, { kind: "thread.move" | "project.copy" }>, chat: { rpc: Rpc; info: MachineInfo; reach: AdminReach }, source: Reached | null,
  connect: (url: string) => Promise<Rpc>, budgetMs: number, opened: Rpc[],
): Promise<LoopOutcome> {
  const { rpc: here, info, reach } = chat;
  const target = await reachMachine(here, info, request.to, connect, budgetMs, opened, everyFleet(reach));
  if (target && "error" in target) return { ok: false, lines: [target.error] };
  const side = async (r: Reached | null): Promise<MoveSide> => {
    const rpc = r?.rpc ?? here;
    return { name: r?.name ?? info.name, rpc, info: r?.info ?? info, snap: withinReach(await readSnapshot(rpc, r?.name), reach) };
  };
  const [from, to] = [await side(source), await side(target)];
  if (reach.level === "project" && request.kind === "thread.move" && to.snap.projects.length === 0) {
    return { ok: false, lines: [`${to.name} does not hold ${reach.title ?? "this project"}. Copy the project there first: covey admin project copy ${reach.projectId ?? "<project>"} --to ${to.name}`] };
  }
  const line = request.kind === "thread.move"
    ? await moveThread(here, from, to, request)
    : await copyProject(from, to, request.project);
  return { ok: true, lines: [line] };
}

/** The fleet a `covey admin extension` verb reaches, made from the same dials as `--on`. */
function extensionFleet(here: Rpc, info: MachineInfo, connect: (url: string) => Promise<Rpc>, budgetMs: number, opened: Rpc[], wide: boolean): ExtensionFleet {
  return {
    here: info.name,
    hereId: info.machineId,
    all: async () => {
      const { reached, missed } = await reachFleet(here, info, connect, budgetMs, opened);
      return { reached: reached.map((r) => ({ name: r.name, rpc: r.rpc, info: r.info })), missed };
    },
    reach: async (names) => {
      const out: { name: string; rpc: Rpc; info?: MachineInfo }[] = [];
      const errors: string[] = [];
      for (const n of names) {
        const r = await reachMachine(here, info, n, connect, budgetMs, opened, wide);
        if (r === null) errors.push(`${n} is this machine`);
        else if ("error" in r) errors.push(r.error);
        else out.push({ name: r.name, rpc: r.rpc, info: r.info });
      }
      return { reached: out, errors };
    },
  };
}

/** One verb, on this machine (`there` null) or on the machine `there` names. */
async function act(request: AdminVerb, chat: { rpc: Rpc; reach: AdminReach }, there: Reached | null, parent?: RemoteParent): Promise<LoopOutcome> {
  const here = chat.rpc;
  const snap = withinReach(await readSnapshot(there?.rpc ?? here, there?.name), chat.reach);
  if (request.kind === "projects") return { ok: true, lines: renderProjects(snap) };
  if (request.kind === "machines") return { ok: false, lines: ["covey admin machines takes no --on"] };
  if (request.kind === "thread.move" || request.kind === "project.copy") return { ok: false, lines: [`covey admin ${request.kind.replace(".", " ")} names two machines`] };
  if (request.kind === "chat.move" || request.kind === "token.rotate") return { ok: false, lines: [`covey admin ${request.kind.replace(".", " ")} is not run this way`] };
  const steps = adminCommands(request, snap, () => crypto.randomUUID());
  if ("error" in steps) return { ok: false, lines: [steps.error] };
  const done: string[] = [];
  for (const step of steps) {
    if (there) await sendThere(here, there, snap, step.command, parent);
    else await here.call("admin.command", { command: step.command });
    done.push(step.done);
  }
  const placed = steps.some((s) => s.placed);
  const lines = [`${done.join(", ")}${there && !placed ? ` on ${there.name}` : ""}`];
  const made = steps.find((s) => s.command.type === "thread.create")?.command;
  if (there && parent && made?.type === "thread.create") lines.push(await supervisedLine(there, made.threadId));
  return { ok: true, lines };
}

/**
 * Whether the machine there kept the chat as the new thread's supervisor
 * (#306). It keeps the link only when it knows this machine as a peer, and a
 * daemon older than the link keeps none. Either way the agent must know where
 * the thread's questions go.
 */
async function supervisedLine(there: Reached, threadId: string): Promise<string> {
  const snap = await readSnapshot(there.rpc, there.name).catch(() => null);
  const t = snap?.threads.find((x) => x.id === threadId);
  if (t?.origin?.remoteParent) return "you supervise it: its questions and approvals come to this conversation as covey ask: turns, and its progress as covey check-in: turns";
  return `${there.name} keeps no link back to this chat, so the thread asks the reader itself. The covey TUI gives each machine the list of the fleet when it connects to both`;
}

/**
 * One command to another machine of the fleet. A delete asks the reader here
 * first, in words that name the machine, and goes only once they say yes.
 * What the chat makes there is filed as the chat's, as `admin.command` files
 * it on this machine. The chat is its supervisor (#306): `remoteParent` names
 * the chat and this machine, and the daemon there sends the thread's questions
 * and approvals back here as `covey ask:` turns. That daemon keeps the pointer
 * only when it knows this machine as a peer; otherwise the thread asks the
 * reader, as before.
 */
async function sendThere(here: Rpc, there: Reached, snap: AdminSnapshot, command: Command, parent?: RemoteParent): Promise<void> {
  if ((ADMIN_DESTRUCTIVE as readonly string[]).includes(command.type)) {
    const summary = describeDestructive(command, {
      project: (id) => snap.projects.find((p) => p.id === id) ?? null,
      thread: (id) => snap.threads.find((t) => t.id === id) ?? null,
      threadsOf: (id) => snap.threads.filter((t) => t.projectId === id).length,
      hasChat: (id) => snap.projects.some((p) => p.chatOf === id),
    }, there.name);
    await here.call("admin.ask", { summary, command });
  }
  const sent: Command = command.type === "thread.create" ? { ...command, origin: { by: "user", client: ADMIN_CLIENT, ...(parent ? { remoteParent: parent } : {}) } } : command;
  await there.rpc.call("command", { ...sent, commandId: crypto.randomUUID() });
}

/** The chat on this machine, as the supervisor of a thread it makes on another one (#306). */
type RemoteParent = { machineId: string; threadId: string; everyFleet?: true };

/** A machine of the fleet, dialled and answering. */
export interface Reached {
  name: string;
  /** The name the reader's client saved the machine under, when it differs. */
  saved: string;
  rpc: Rpc;
  info: MachineInfo;
}

/** A machine of the fleet that did not answer, and why. */
export interface Unreached {
  name: string;
  why: string;
}

/**
 * Dial every machine this one knows of, and keep the ones of this fleet.
 *
 * Each dial is bounded (`budgetMs`) up to its `hello`, and no further: a
 * machine asleep on the tailnet would otherwise hang the command until TCP
 * gives up, but a clone that `project create` starts there may take minutes
 * and must not be cut off. A machine of another fleet is left out and not
 * reported, because the reader drew that line on purpose; `every` is the covey
 * chat's reach, and keeps the machines of every fleet. The same machine
 * under two addresses is kept once.
 */
export async function reachFleet(
  here: Rpc, info: MachineInfo, connect: (url: string) => Promise<Rpc>, budgetMs: number, opened: Rpc[], every = false,
): Promise<{ reached: Reached[]; missed: Unreached[] }> {
  const access = (await here.call("machine.access", {})) as { peers?: PeerMachine[]; fleet?: PeerMachine[] };
  const peers = access.peers ?? access.fleet ?? [];
  const fleet = fleetKey(fleetOf(info.settings?.fleet));
  // An entry for this machine is not dialled: its address may not answer from
  // here, and this machine would then be listed as one that did not answer.
  const others = peers.filter((p) => p.machineId !== info.machineId);
  const answers = await Promise.all(others.map((p) => dialPeer(p, connect, budgetMs, opened)));
  const seen = new Set([info.machineId]);
  const reached: Reached[] = [];
  const missed: Unreached[] = [];
  for (const a of answers) {
    if ("why" in a) { missed.push(a); continue; }
    if (seen.has(a.info.machineId) || (!every && fleetKey(fleetOf(a.info.settings?.fleet)) !== fleet)) continue;
    seen.add(a.info.machineId);
    reached.push(a);
  }
  return { reached, missed };
}

/** Dial one machine and say `hello`, inside the budget. */
export async function dialPeer(peer: PeerMachine, connect: (url: string) => Promise<Rpc>, budgetMs: number, opened: Rpc[]): Promise<Reached | Unreached> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = { over: false };
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { late.over = true; reject(new Error(`no answer in ${budgetMs / 1000}s`)); }, budgetMs);
    timer.unref?.();
  });
  const exchange = (async () => {
    const rpc = await connect(withToken(peer.url, peer.token));
    // Kept for the `finally` of `runAdmin`, even when it answers too late.
    opened.push(rpc);
    if (late.over) throw new Error("gave up");
    const info = (await rpc.call("hello", { protocolVersion: PROTOCOL_VERSION, client: ADMIN_CLIENT })) as MachineInfo;
    return { name: info.name || peer.name, saved: peer.name, rpc, info };
  })();
  exchange.catch(() => {});
  try {
    return await Promise.race([exchange, budget]);
  } catch (e) {
    return { name: peer.name, why: said(e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The machine `--on` names, by the name the reader's client gave it or the
 * name the machine gives itself, whichever case. This machine's own name is
 * `null`: there is nothing to dial.
 */
export async function reachMachine(
  here: Rpc, info: MachineInfo, name: string, connect: (url: string) => Promise<Rpc>, budgetMs: number, opened: Rpc[], every = false,
): Promise<Reached | null | { error: string }> {
  const want = name.toLowerCase();
  if (info.name.toLowerCase() === want) return null;
  const { reached, missed } = await reachFleet(here, info, connect, budgetMs, opened, every);
  const hits = reached.filter((r) => [r.name, r.saved, r.info.machineId].some((n) => n.toLowerCase() === want));
  // Two fleets may each have a machine of this name. The one in the chat's own
  // fleet is the one the reader means; with none there, covey does not choose.
  const own = hits.find((r) => fleetKey(fleetOf(r.info.settings?.fleet)) === fleetKey(fleetOf(info.settings?.fleet)));
  if (own) return own;
  const away = missed.find((m) => m.name.toLowerCase() === want);
  if (hits.length === 1 && !away) return hits[0]!;
  if (hits.length > 0) {
    const which = hits.map((r) => `${r.info.machineId} in the fleet ${fleetOf(r.info.settings?.fleet)}`).join(", ");
    return { error: `more than one machine is called ${name}: ${which}${away ? ", and one that did not answer" : ""}. Name one by its id. Nothing was changed` };
  }
  if (away) return { error: `${away.name} did not answer: ${away.why}. Nothing was changed there` };
  const names = [info.name, ...reached.map((r) => r.name)];
  return { error: `no machine of ${every ? "any" : "this"} fleet is called ${name}. ${every ? "The machines are" : "The fleet is"} ${names.join(", ")}${missed.length ? `, and ${missed.map((m) => m.name).join(", ")} did not answer` : ""}` };
}

/** The words after a machine that serves the web client, and after none. */
export const SERVES_WEB = "  serves the web client";
export const NO_WEB = "no machine that answered serves the web client, so no address opens covey on a phone. To start it, the reader presses enter on a machine in the covey TUI and chooses \"Web server: off\"";

/**
 * `covey admin machines`: this machine, then the rest of the fleet. Each
 * machine says when it serves the web client, because the chat must not give
 * the reader an address that answers 404 (#320).
 */
export function renderMachines(info: MachineInfo, fleet: { reached: Reached[]; missed: Unreached[] }): string[] {
  const web = (m: MachineInfo) => (m.settings.webEnabled ? SERVES_WEB : "");
  const lines = [`  ${info.name}  (this machine, where the chat runs)${web(info)}`];
  // A machine of another fleet says which one, because the reader keeps them apart.
  const own = fleetKey(fleetOf(info.settings.fleet));
  const line = (m: MachineInfo) => (fleetKey(fleetOf(m.settings.fleet)) === own ? "" : `  (fleet ${fleetOf(m.settings.fleet)})`);
  for (const r of fleet.reached) lines.push(`  ${r.name}${line(r.info)}${web(r.info)}`);
  for (const m of fleet.missed) lines.push(`  ${m.name}  did not answer: ${m.why}`);
  if (![info, ...fleet.reached.map((r) => r.info)].some((m) => m.settings.webEnabled)) lines.push(NO_WEB);
  if (fleet.reached.length === 0 && fleet.missed.length === 0) lines.push("this machine knows of no other machine. The covey TUI tells it the fleet when it connects");
  else lines.push("act on one with covey admin --on <machine> …");
  return lines;
}
