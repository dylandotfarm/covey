import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { openSync, mkdirSync } from "node:fs";
import { DEFAULT_PORT } from "@covey/protocol";
import { runTui, loadConfig, saveConfig, localMachine, type RelaunchRequest } from "@covey/tui";
import { runDaemon, installStopHandlers, dataDir, loadDaemonConfig, webAddresses, withToken, tailscaleSelf, Updater, sourceInfo, readPidFile, clearPidFile, pidFilePath, isAlive, buildInfo, buildDirs, newestBuildMtime, buildIsNewerThan } from "@covey/daemon";
import { daemonArgs } from "./daemonArgs.js";
import { parseLoopArgs, runLoop, LOOP_USAGE } from "./loop.js";
import { parseEnvArgs, runEnv, ENV_USAGE } from "./env.js";
import { RULE_USAGE, parseRuleArgs, runRule } from "./rule.js";
import { DECIDE_USAGE, parseDecideArgs, runDecide } from "./decide.js";
import { FORGE_USAGE, parseForgeArgs, runForge } from "./forge.js";
import { EVENTS_USAGE, parseEventsArgs, runEvents } from "./events.js";
import { parseShowArgs, runShow, SHOW_USAGE } from "./show.js";
import { PEER_BUDGET_MS, parseThreadsArgs, runThreads, THREADS_USAGE } from "./threads.js";
import { parseTimerArgs, runTimer, TIMER_USAGE } from "./timer.js";
import { ANSWER_USAGE, parseAnswerArgs, runAnswer } from "./answer.js";
import { parseSetupArgs, runSetup, SETUP_USAGE } from "./setup.js";
import { parseAdminArgs, runAdmin, ADMIN_USAGE } from "./admin.js";
import { runTokenRotate, tokenHidden } from "./token.js";
import { openRpc } from "./loop.js";
import { childEnv, releaseNodeEnv } from "./nodeEnv.js";

const argv = process.argv.slice(2);
// A leading flag belongs to `tui`, except for help: `covey --help` has to
// print the usage, not open the TUI.
const help = ["-h", "--help", "help"];
const cmd = argv[0] && (!argv[0].startsWith("-") || help.includes(argv[0])) ? argv[0] : "tui";
const flag = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const has = (f: string) => argv.includes(f);

// React has read NODE_ENV by now — the imports above evaluated first — so every
// command but the TUI can have its environment back. See `nodeEnv.ts`.
if (cmd !== "tui" && cmd !== "open") releaseNodeEnv();

// The commands that start, stop or change a daemon read a help flag before
// anything else, so `covey daemon --help` starts no daemon and `covey stop -h`
// stops none.
const DAEMON_COMMANDS = ["tui", "open", "update", "daemon", "machines", "info", "restart", "stop"];
const asksHelp = DAEMON_COMMANDS.includes(cmd) && argv.some((a) => a === "-h" || a === "--help");

async function main() {
  if (asksHelp) return usage();
  switch (cmd) {
    case "tui":
    case "open": {
      const cfg = loadConfig();
      const local = localMachine();
      if (!has("--no-local")) {
        if (!(await healthy(localPort()))) await spawnDaemon();
        else await warnIfStale(here());
      }
      const machines = has("--no-local") ? cfg.machines : [local, ...cfg.machines.filter((m) => m.url !== local.url)];
      // The TUI cannot rebuild the code it is running from, so it asks us to:
      // it quits with a relaunch request and we do the work out here, with a
      // plain terminal to report into.
      // `buildDirs` covers every package, not just ours: `tsc -b` rewrites only
      // what changed, so a new keybinding moves packages/tui and leaves this
      // file's mtime alone.
      const dirs = buildDirs(here());
      const { relaunch } = await runTui({
        machines,
        source: await sourceInfo(here()).catch(() => null),
        build: await buildInfo(here()).catch(() => null),
        watchBuild: () => newestBuildMtime(dirs),
        canRelaunch: true,
        notice: takeNotice(),
      });
      // The TUI is off the screen, so React has no further use for NODE_ENV and
      // the work below — a rebuild, a daemon, a relaunch — must not inherit it.
      releaseNodeEnv();
      if (relaunch) return relaunchSelf(await applyRelaunch(relaunch));
      process.exit(0);
    }
    case "update": {
      const result = await update();
      if (result.ok && !has("--no-local")) await restartLocalDaemon();
      process.exit(result.ok ? 0 : 1);
    }
    case "daemon": {
      const port = flag("--port") ? portFlag() : process.env.COVEY_PORT ? localPort() : undefined;
      const d = await runDaemon({ port, bind: flag("--bind"), name: flag("--name") });
      installStopHandlers(d);
      return;
    }
    case "machines": {
      const cfg = loadConfig();
      const sub = argv[1];
      if (sub === "add") {
        const url = argv[2]; const name = flag("--name") ?? (url ? new URL(url).hostname : "machine"); const token = flag("--token");
        if (!url) return usage();
        cfg.machines = cfg.machines.filter((m) => m.url !== url);
        cfg.machines.push({ name, url, token });
        saveConfig(cfg); console.log(`added ${name} → ${url}`); return;
      }
      if (sub === "rm") { cfg.machines = cfg.machines.filter((m) => m.url !== argv[2] && m.name !== argv[2]); saveConfig(cfg); console.log("removed"); return; }
      for (const m of cfg.machines) console.log(`${m.name.padEnd(16)} ${m.url}${m.token ? "  (token)" : ""}`);
      if (cfg.machines.length === 0) console.log("no remote machines. add one: covey machines add ws://host:3790 --name host");
      return;
    }
    case "info": return printInfo();
    case "token": return runToken();
    case "issue":
    case "pr":
    case "review":
    case "project": {
      // The loop of #94, from an agent's shell. The daemon does the work; this
      // asks, prints the answer, and exits, so a tool call sees one result.
      return agentCommand(parseLoopArgs(argv), LOOP_USAGE, (r) => runLoop(r, agentEnv()));
    }
    case "threads": case "answer": case "timer": case "setup": case "admin": case "show": case "forge": case "events": case "rule": case "decide":
      return runAgentCommand(cmd);
    case "env": {
      // The names of this thread's secrets, or one command run with them.
      // Nothing here prints a value: the whole point is that the transcript
      // never holds one (#126).
      const parsed = parseEnvArgs(argv);
      if ("error" in parsed) { console.error(`covey: ${parsed.error}\n\n${ENV_USAGE}`); process.exit(2); }
      const out = await runEnv(parsed.request, { threadId: flag("--thread") ?? process.env.COVEY_THREAD_ID, port: flag("--port") ? portFlag() : localPort() });
      if (out.lines.length) (out.ok ? console.log : console.error)(out.lines.join("\n"));
      if (!out.ok || !out.run) process.exit(out.ok ? 0 : 1);
      // The command takes this process's place at the terminal: its output is
      // the tool's output, and its exit code is covey's.
      const child = spawn(out.run.command, out.run.args, { stdio: "inherit", env: { ...process.env, ...out.run.env } });
      child.on("error", (e: any) => { console.error(`covey: could not run ${out.run!.command}: ${e?.message ?? e}`); process.exit(127); });
      child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 0));
      return;
    }
    case "restart":
      process.exit((await restartLocalDaemon()) ? 0 : 1);
    case "stop":
      process.exit((await stopDaemon(flag("--port") ? portFlag() : localPort())) ? 0 : 1);
    case "-h": case "--help": case "help": return usage();
    default: return usage(1);
  }
}

/** `covey info`: this machine's daemon, and the addresses another machine or a phone uses. */
/** One of the commands an agent runs from its shell, each of which asks the local daemon once. */
function runAgentCommand(name: "threads" | "answer" | "timer" | "setup" | "admin" | "show" | "forge" | "events" | "rule" | "decide"): Promise<never> {
  switch (name) {
    // The other threads of this thread's project, wherever in the fleet they
    // run. This one dials the other machines itself, which is what a
    // client does; the local daemon only says which machines there are.
    case "threads": return agentCommand(parseThreadsArgs(argv), THREADS_USAGE, (r) => runThreads(r, agentEnv()));
    // The turn an agent asks for later. The daemon holds the record
    // and fires it from the thread's row, so a restart loses nothing; this
    // asks, prints the answer, and exits.
    // The supervisor answers a thread it spawned (#54). The daemon checks
    // that this thread is the one that spawned the asker.
    case "answer": return agentCommand(parseAnswerArgs(argv), ANSWER_USAGE, (r) => runAnswer(r, agentEnv()));
    case "timer": return agentCommand(parseTimerArgs(argv), TIMER_USAGE, (r) => runTimer(r, agentEnv()));
    // This machine's setup checklist (#252). The covey chat reads it to set
    // the machine up with the reader; it reads and changes nothing.
    case "setup": return agentCommand(parseSetupArgs(argv), SETUP_USAGE, () => runSetup(agentEnv()));
    // The admin tier, from the covey chat (#247). The daemon decides who may:
    // it gave the chat's session a key, and this passes it back. `--thread`
    // is a scope here, so the thread that speaks is the environment's alone.
    case "admin": return agentCommand(parseAdminArgs(argv), ADMIN_USAGE, (r) => runAdmin(r, { ...agentEnv(), threadId: process.env.COVEY_THREAD_ID, adminKey: process.env.COVEY_ADMIN_KEY, defer: deferCommand }));
    // A picture or a video into the conversation (#160). The daemon copies
    // the file into the thread's own files and writes one note that carries
    // it; nothing here reads the bytes.
    case "show": return agentCommand(parseShowArgs(argv), SHOW_USAGE, (r) => runShow(r, agentEnv()));
    // Try a forge preset against a real pull request (#251). The daemon runs
    // the verbs, because the commands run on its machine with its logins.
    case "forge": return agentCommand(parseForgeArgs(argv), FORGE_USAGE, (r) => runForge(r, agentEnv()));
    // The journal of events (#251): what happened here, and what each rule did.
    case "events": return agentCommand(parseEventsArgs(argv), EVENTS_USAGE, (r) => runEvents(r, agentEnv()));
    // Which rules match an event, and what would run (#251, step 4). Runs nothing.
    case "rule": return agentCommand(parseRuleArgs(argv), RULE_USAGE, (r) => runRule(r, agentEnv()));
    // The decision model (#313): the daemon holds the key and asks the host.
    case "decide": return agentCommand(parseDecideArgs(argv), DECIDE_USAGE, (r) => runDecide(r, agentEnv()));
  }
}

/**
 * Run `covey <args>` again, detached, so it outlives the command that started
 * it (`covey admin chat move` waits for the chat's turn to end). Its output is
 * nobody's: it reports a failure to the chat as a message.
 */
function deferCommand(args: string[]): void {
  const port = flag("--port") ? ["--port", String(portFlag())] : [];
  const child = spawn(process.execPath, [process.argv[1]!, ...args, ...port], { detached: true, stdio: "ignore", env: process.env });
  child.on("error", () => {});
  child.unref();
}

/** The thread an agent's command speaks for, and the daemon it asks. */
function agentEnv(): { threadId: string | undefined; port: number } {
  return { threadId: flag("--thread") ?? process.env.COVEY_THREAD_ID, port: flag("--port") ? portFlag() : localPort() };
}

/**
 * One command an agent runs from its shell: read it, ask the daemon, print the
 * answer, and exit, so a tool call sees one result. A spelling covey cannot
 * read exits 2 with the usage; a refusal exits 1 with the daemon's sentence.
 */
async function agentCommand<R>(parsed: { request: R } | { error: string }, help: string, run: (r: R) => Promise<{ ok: boolean; lines: string[] }>): Promise<never> {
  if ("error" in parsed) { console.error(`covey: ${parsed.error}\n\n${help}`); process.exit(2); }
  const out = await run(parsed.request);
  (out.ok ? console.log : console.error)(out.lines.join("\n"));
  process.exit(out.ok ? 0 : 1);
}

/** `covey info`: this machine's daemon, and the addresses a phone dials. */
async function printInfo(): Promise<void> {
  // `--port` and `--bind` name the daemon the way `covey daemon` does, so
  // the hint matches a daemon started with the same flags.
  const c = loadDaemonConfig({ port: flag("--port") ? portFlag() : process.env.COVEY_PORT ? localPort() : undefined, bind: flag("--bind") });
  // The token is for a person at a terminal of their own, and for nothing
  // else (#319): what an agent prints goes to the model and the transcript.
  const hidden = tokenHidden(process.env, process.stdout.isTTY === true);
  console.log(`machine id : ${c.machineId}\nname       : ${c.name}\nport       : ${c.port}\nbind       : ${c.bind}\ntoken      : ${hidden ?? c.token}\ndata dir   : ${dataDir()}`);
  const ts = await tailscaleSelf();
  const host = ts?.dnsName || "<this-machine>.<tailnet>.ts.net";
  console.log(`\nFrom another machine on your tailnet (auto-authenticated, same tailscale user):\n  covey machines add ws://${host}:${c.port} --name ${c.name}\nOutside tailscale, add --token ${hidden ? "<the token>" : c.token}`);
  const addresses = webAddresses({ port: c.port, bind: c.bind, tailnetName: ts?.dnsName, tailnetIps: ts?.ips });
  const lines = addresses.map((a) => `  ${(hidden ? a.url : withToken(a, c.token)).padEnd(60)} ${a.kind}${a.reachable ? "" : `  (not with --bind ${c.bind}; use --bind all)`}`);
  const head = hidden
    ? "On a phone (a tailnet address needs no token. The others need it, and covey does not print it here: run `covey info` in a terminal of your own on this machine)"
    : "On a phone (a tailnet address needs no token; the others carry it one time and the page keeps it)";
  console.log(`\n${head}:\n${lines.join("\n") || "  no address: tailscale is not running and the machine has no LAN interface"}`);
  if (!(c.webEnabled ?? process.env.COVEY_WEB === "1")) console.log(`  The web client is off, so these addresses answer 404. To start it, press enter on this machine in the TUI and choose "Web server: off".`);
}

/** `covey token rotate`. */
async function runToken(): Promise<never> {
  // A new token for this machine, put into the peer list of the fleet (#319).
  const words = argv.filter((w, i) => w !== "--port" && argv[i - 1] !== "--port");
  const out = await runTokenRotate(words, flag("--port") ? portFlag() : localPort(), process.env.COVEY_THREAD_ID, { connect: openRpc, budgetMs: PEER_BUDGET_MS, saveLocal: saveLocalToken });
  (out.ok ? console.log : console.error)(out.lines.join("\n"));
  process.exit(out.ok ? 0 : 1);
}

/**
 * Put a rotated token where the covey TUI on this machine saved the old one
 * (#319), and answer how many saved machines changed.
 */
function saveLocalToken(old: string, next: string): number {
  const cfg = loadConfig();
  let n = 0;
  for (const m of cfg.machines) if (m.token === old) { m.token = next; n++; }
  if (n) saveConfig(cfg);
  return n;
}

function usage(code = 0) {
  console.log(`covey — multi-agent TUI for Claude Code

  covey                      open the TUI (starts a local daemon if needed)
  covey --no-local           open the TUI without the local machine
  covey daemon [--bind tailnet|loopback|all|<ip>] [--port N] [--name NAME]
                             run the per-machine daemon in the foreground
  covey machines             list saved remote machines
  covey machines add <ws-url> [--name NAME] [--token TOKEN]
  covey machines rm <name|url>
  covey restart              stop the local daemon and start it again, so a new
                             build takes effect (ends any turns it is running)
  covey stop [--port N]      stop one daemon by port, and leave it stopped. Use
                             this to clean up a throwaway instance; never a
                             pattern, which matches every daemon on the machine
  covey update               pull, rebuild and restart the local daemon. Inside the
                             TUI, ctrl+k → "Update covey" does this and relaunches
  covey info                 show this machine's daemon id, port, token, and pairing hint.
                             The token shows only in a terminal of your own, never to an agent
  covey token rotate         give this machine a new token, and tell the other machines

Inside a covey thread (the /covey skill runs these):
${LOOP_USAGE}
${SHOW_USAGE}
${FORGE_USAGE}
${EVENTS_USAGE}
${RULE_USAGE}
${DECIDE_USAGE}
${THREADS_USAGE}
${ANSWER_USAGE}
${TIMER_USAGE}
${ENV_USAGE}
${SETUP_USAGE}

${ADMIN_USAGE}

One machine, from a fresh clone: \`pnpm run setup\` builds covey and puts this
command on your PATH. Run it again after you move the checkout.`);
  process.exit(code);
}

const here = () => dirname(fileURLToPath(import.meta.url));

/** The local daemon's port. COVEY_PORT lets a second covey run side by side. */
function localPort(): number {
  const n = Number(process.env.COVEY_PORT);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_PORT;
}

/** The port in `--port`. A bad value stops the command; it never falls back to
 *  the default port, because that is a different daemon. */
function portFlag(): number {
  const n = Number(flag("--port"));
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.error(`covey: --port needs a number from 1 to 65535, not ${JSON.stringify(flag("--port"))}`);
    process.exit(2);
  }
  return n;
}

/** Pull, install if the lockfile moved, and rebuild the checkout we run from. */
async function update(): Promise<{ ok: boolean; text: string }> {
  const updater = new Updater("client", () => {}, here());
  // Steps run in order, so reporting each one the first time it leaves
  // "pending" prints the log in the order the work actually happened.
  const reported = new Set<string>();
  updater.on((u) => {
    for (const s of u.steps) {
      if (reported.has(s.name) || s.status === "pending") continue;
      if (s.status === "running") { reported.add(s.name); console.log(`covey: ${s.label}…`); }
      else if (s.status === "skipped") { reported.add(s.name); console.log(`covey: ${s.label} skipped${s.note ? ` (${s.note})` : ""}`); }
    }
  });
  console.log("covey: updating");
  const u = await updater.runToCompletion({ restart: false });
  for (const s of u.steps) {
    if (s.status === "failed") console.error(`covey: ${s.label} failed${s.note ? ` (${s.note})` : ""}\n${s.output.trim()}`);
  }
  if (u.state === "failed") { console.error(`covey: update failed — ${u.error}`); return { ok: false, text: `update failed: ${u.error}` }; }
  const moved = u.fromCommit !== u.toCommit;
  const text = moved ? `updated ${u.fromCommit} → ${u.toCommit}` : `already up to date (${u.toCommit ?? "?"}), rebuilt`;
  console.log(`covey: ${text}`);
  return { ok: true, text };
}

/**
 * Stop the daemon on one port, and signal that one pid only.
 *
 * Every daemon runs the same program, so a pattern such as `pkill -f
 * "index.js daemon"` matches all of them. A session once killed the daemon
 * that hosted it that way. The pid comes from `/health` on the port, or from
 * the pid file the daemon wrote for that port. Both name one process.
 *
 * Returns true when nothing listens on the port any more.
 */
async function stopDaemon(port: number): Promise<boolean> {
  const h = await health(port);
  const rec = readPidFile(port);
  const pid = h?.pid ?? (rec && isAlive(rec.pid) ? rec.pid : undefined);
  if (!h && !pid) {
    // The pid file outlived the process it named. Take it away.
    if (rec) clearPidFile(port, rec.pid);
    console.log(`covey: no daemon on port ${port}`);
    return true;
  }
  if (!pid) {
    // A daemon that predates both the pid in /health and the pid file.
    console.error(`the daemon on port ${port} does not report its pid, and it wrote no pid file.`);
    console.error("stop that one process by hand, then run covey again:");
    console.error(`  kill $(lsof -ti :${port})`);
    return false;
  }
  if (h?.pid && rec && rec.pid !== h.pid && isAlive(rec.pid)) {
    // Two instances, one port. The port is still the address the user named,
    // so go on — but say which daemon is about to stop.
    console.error(`covey: warning — port ${port} belongs to pid ${h.pid}, but ${pidFilePath(port)} names pid ${rec.pid}.`);
    console.error("covey: another covey instance holds this port. covey stops the one on the port.");
  }
  const who = h ? ` — machine "${h.name}" (${h.machineId.slice(0, 8)})` : "";
  console.log(`covey: stopping daemon pid ${pid} on port ${port}${who}${h?.startedAt ? `, up since ${h.startedAt}` : ""}`);
  console.log("covey: this ends any turns it is running, including sessions hosted by it");
  try { process.kill(pid, "SIGTERM"); } catch (e: any) { console.error(`could not signal pid ${pid}: ${e.message}`); return false; }
  for (let i = 0; i < 40; i++) { if (!isAlive(pid) && !(await health(port))) break; await new Promise((r) => setTimeout(r, 250)); }
  if (isAlive(pid) || (await health(port))) {
    console.error(`covey: daemon pid ${pid} did not stop. Stop that one process: kill -9 ${pid}`);
    return false;
  }
  clearPidFile(port, pid);
  console.log(`covey: daemon stopped (pid ${pid})`);
  return true;
}

/**
 * Stop the local daemon and start a fresh one from the build on disk.
 *
 * The stop has to succeed before the start: a second daemon cannot bind a port
 * the first one still holds. That makes `isAlive` the hinge of this function,
 * and a zombie daemon used to read as alive there — so "update & restart" said
 * `the daemon did not restart` about a restart that would have worked, and then
 * skipped it (#153). `isAlive` refuses a zombie now; see `pidfile.ts`.
 */
async function restartLocalDaemon(): Promise<boolean> {
  const port = localPort();
  if (!(await stopDaemon(port))) return false;
  await spawnDaemon();
  const fresh = await health(port);
  console.log(fresh ? `covey: daemon restarted (pid ${fresh.pid})` : "covey: daemon did not come back; see the log");
  return !!fresh;
}

/** Do what the TUI asked for on its way out, and report it on the way back in. */
async function applyRelaunch(req: RelaunchRequest): Promise<Notice> {
  let notice: Notice = { text: "relaunched", tone: "info" };
  if (req.update) {
    const r = await update();
    notice = { text: r.text, tone: r.ok ? "success" : "error" };
    if (!r.ok) req = { ...req, restartDaemon: false };
  }
  if (req.restartDaemon && !has("--no-local")) {
    const ok = await restartLocalDaemon();
    if (!ok) notice = { text: `${notice.text} — the daemon did not restart`, tone: "error" };
  }
  return notice;
}

/**
 * Start again from the build that now exists on disk. `process.execve` replaces
 * this process outright, which is exactly what we want — same pid, same
 * terminal, no supervisor left behind. Where it does not exist (older Node,
 * Windows) we spawn a child on the same stdio and wait for it, so the shell
 * still sees one foreground process.
 */
function relaunchSelf(notice: Notice): void {
  const args = [...process.execArgv, ...process.argv.slice(1)];
  const env = { ...process.env, COVEY_NOTICE: notice.text, COVEY_NOTICE_TONE: notice.tone };
  if (process.stdin.isTTY) { try { process.stdin.setRawMode(false); } catch { /* not raw */ } }
  const execve = (process as unknown as { execve?: (file: string, argv: string[], env: NodeJS.ProcessEnv) => never }).execve;
  if (typeof execve === "function") {
    try { execve.call(process, process.execPath, [process.execPath, ...args], env); } catch (e: any) { console.error(`covey: exec failed (${e.message}); starting a child instead`); }
  }
  const child = spawn(process.execPath, args, { stdio: "inherit", env, cwd: process.cwd() });
  child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 0));
}

interface Notice { text: string; tone: "info" | "error" | "success" }

/** The line handed over by the process that relaunched us, if any. */
function takeNotice(): Notice | undefined {
  const text = process.env.COVEY_NOTICE;
  if (!text) return undefined;
  const tone = process.env.COVEY_NOTICE_TONE;
  // Consume it, so a daemon or Claude session we spawn does not inherit it.
  delete process.env.COVEY_NOTICE;
  delete process.env.COVEY_NOTICE_TONE;
  return { text, tone: tone === "error" || tone === "success" ? tone : "info" };
}

interface Health { machineId: string; name: string; pid: number; startedAt?: string }

async function health(port: number): Promise<Health | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? ((await r.json()) as Health) : null;
  } catch { return null; }
}

async function healthy(port: number): Promise<boolean> {
  return (await health(port)) !== null;
}

/**
 * The CLI reuses a healthy daemon, so one started before the current build
 * keeps serving old behaviour with no outward sign. Say so rather than letting
 * it be debugged the hard way.
 *
 * The pid and the start time come from `/health` on the port, or from the pid
 * file for that port. Both already name one daemon; this adds no third way.
 *
 * The build is every package, not this file alone: `tsc -b` rewrites only the
 * packages that changed, so a change to the daemon leaves the mtime of
 * `cli/dist/index.js` where it was.
 */
async function warnIfStale(dir: string) {
  try {
    const port = localPort();
    const h = await health(port);
    const rec = readPidFile(port);
    const startedAt = h?.startedAt ?? (rec && isAlive(rec.pid) ? rec.startedAt : undefined);
    const pid = h?.pid ?? rec?.pid;
    if (!startedAt) return;
    if (buildIsNewerThan(dir, startedAt)) {
      console.error(`covey: the daemon on port ${port} (pid ${pid ?? "unknown"}) started before the current build — ctrl+k → \"Update covey\", or run \`covey restart\``);
      await new Promise((r) => setTimeout(r, 1200));
    }
  } catch { /* advisory only */ }
}

async function spawnDaemon() {
  const logDir = join(dataDir(), "logs"); mkdirSync(logDir, { recursive: true });
  const out = openSync(join(logDir, "daemon.log"), "a");
  const port = localPort();
  const args = daemonArgs(here(), port);
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", out, out], env: childEnv() });
  child.unref();
  for (let i = 0; i < 40; i++) { if (await healthy(port)) return; await new Promise((r) => setTimeout(r, 250)); }
  console.error(`local daemon did not start; see ${join(logDir, "daemon.log")}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
