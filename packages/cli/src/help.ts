/**
 * The help of the `covey` command (#322).
 *
 * `covey --help` is for a person at a terminal, so it is short and it starts
 * with the first command a new user needs. The commands an agent runs are
 * behind `covey help agent`, and the covey chat's own verbs are behind
 * `covey help admin`. `covey <command> --help` prints the usage of that one
 * command. A person reads the last line first, so each text ends with the
 * one thing to do next.
 *
 * Pure: `main.ts` decides when to print, and this module decides what.
 */
import { LOOP_USAGE } from "./loop.js";
import { ENV_USAGE } from "./env.js";
import { RULE_USAGE } from "./rule.js";
import { DECIDE_USAGE } from "./decide.js";
import { FORGE_USAGE } from "./forge.js";
import { EVENTS_USAGE } from "./events.js";
import { SHOW_USAGE } from "./show.js";
import { THREADS_USAGE } from "./threads.js";
import { FILES_USAGE } from "./files.js";
import { TIMER_USAGE } from "./timer.js";
import { ANSWER_USAGE } from "./answer.js";
import { CHECK_IN_USAGE } from "./checkIn.js";
import { SETUP_USAGE } from "./setup.js";
import { ADMIN_USAGE } from "./admin.js";
import { SYNC_USAGE } from "./sync.js";
import { TOKEN_USAGE } from "./token.js";

const TUI_USAGE = `  covey                      open the TUI. Starts a daemon on this machine if none runs
  covey --no-local           open the TUI without this machine`;

const DAEMON_USAGE = `  covey daemon [--bind tailnet|loopback|all|<ip>] [--port N] [--name NAME]
                             run this machine's daemon in the foreground`;

const MACHINES_USAGE = `  covey machines             list the other machines you saved
  covey machines add <ws-url> [--name NAME] [--token TOKEN]
                             save a machine. \`covey info\` on that machine prints the address
  covey machines rm <name|url>
                             remove a saved machine`;

const INFO_USAGE = `  covey info [--port N]      this machine's id, port and data directory, and the addresses
                             that another machine or a phone uses. The token shows only in a
                             terminal of your own, never to an agent`;

const UPDATE_USAGE = `  covey update [--no-local]  pull, rebuild and restart the daemon on this machine. In the
                             TUI, ctrl+k → "Update covey" does the same`;

const RESTART_USAGE = `  covey restart              stop the daemon on this machine and start it again, so a new
                             build takes effect. This ends every turn the daemon runs`;

const STOP_USAGE = `  covey stop [--port N]      stop the daemon on one port, and leave it stopped. Never stop
                             a daemon with a pattern: every daemon runs the same program`;

/** The short help: the commands for a person, in the order a new user needs them. */
export const PERSON_USAGE = `covey — agents for Claude Code, on every machine you own

Start here:
  covey setup                check this machine: Claude Code, gh, Tailscale and more
  covey                      open the TUI. Starts a daemon on this machine if none runs

This machine:
  covey info                 the addresses for another machine or a phone
  covey machines             the other machines you saved: add and rm change the list
  covey sync                 the copies of the other machines' conversations kept here
  covey update               pull, rebuild and restart covey
  covey restart              restart the daemon. This ends every turn it runs
  covey stop [--port N]      stop the daemon on one port
  covey daemon               run the daemon in the foreground
  covey token rotate         give this machine a new token

\`covey help agent\` lists the commands an agent runs in a thread, and \`covey help admin\`
the commands of the covey chat. \`covey <command> --help\` shows one command.`;

/** The commands an agent runs from its shell, inside a covey thread. */
export const AGENT_USAGE = `Inside a covey thread (the /covey skill runs these):

${LOOP_USAGE}
${SHOW_USAGE}
${TIMER_USAGE}
${THREADS_USAGE}
${FILES_USAGE}
${ANSWER_USAGE}
${CHECK_IN_USAGE}
${ENV_USAGE}
${EVENTS_USAGE}
${SYNC_USAGE}
${RULE_USAGE}
${DECIDE_USAGE}
${FORGE_USAGE}

These run inside a covey thread, where COVEY_THREAD_ID is set. --thread <id> names another one.`;

/** The usage of each command, by the word that starts it. */
const COMMAND_USAGE: Record<string, string> = {
  tui: TUI_USAGE,
  open: TUI_USAGE,
  daemon: DAEMON_USAGE,
  machines: MACHINES_USAGE,
  info: INFO_USAGE,
  update: UPDATE_USAGE,
  restart: RESTART_USAGE,
  stop: STOP_USAGE,
  token: TOKEN_USAGE,
  setup: SETUP_USAGE,
  issue: LOOP_USAGE,
  pr: LOOP_USAGE,
  review: LOOP_USAGE,
  project: LOOP_USAGE,
  env: ENV_USAGE,
  threads: THREADS_USAGE,
  files: FILES_USAGE,
  answer: ANSWER_USAGE,
  "check-in": CHECK_IN_USAGE,
  timer: TIMER_USAGE,
  admin: ADMIN_USAGE,
  show: SHOW_USAGE,
  forge: FORGE_USAGE,
  events: EVENTS_USAGE,
  sync: SYNC_USAGE,
  rule: RULE_USAGE,
  decide: DECIDE_USAGE,
};

/** The topics of `covey help <topic>` that are not one command. */
const TOPIC_USAGE: Record<string, string> = { agent: AGENT_USAGE, admin: ADMIN_USAGE };

const HELP_FLAGS = new Set(["-h", "--help"]);
/** Flags whose value is free text: a `--help` there is the text, not a request. */
const TEXT_FLAGS = new Set(["--text", "--body", "--note", "--message", "--title", "--choice"]);

/** True when `word` is a command that `covey` knows. */
export function isCommand(word: string): boolean {
  return Object.hasOwn(COMMAND_USAGE, word);
}

/**
 * The help that a command line asks for, or null when it asks for none.
 * The answer is a topic: "" for the short help, a command, `agent` or `admin`.
 *
 * `covey --help`, `covey help <topic>` and `covey <command> --help` ask. A
 * `--help` after `--` belongs to the command that `covey env exec` runs, and
 * one after `--text` is the text.
 */
export function helpTopic(argv: string[]): string | null {
  const first = argv[0];
  if (first === undefined) return null;
  if (HELP_FLAGS.has(first)) return "";
  if (first === "help") return argv[1] ?? "";
  const command = first.startsWith("-") ? "tui" : first;
  if (!isCommand(command)) return null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") break;
    if (HELP_FLAGS.has(argv[i]!) && !TEXT_FLAGS.has(argv[i - 1] ?? "")) return command;
  }
  return null;
}

/** The text for a topic. `ok` is false when covey does not know the topic. */
export function helpText(topic: string): { ok: boolean; text: string } {
  if (topic === "") return { ok: true, text: PERSON_USAGE };
  const text = TOPIC_USAGE[topic] ?? COMMAND_USAGE[topic];
  if (text !== undefined) return { ok: true, text };
  return { ok: false, text: `${PERSON_USAGE}\n\ncovey: there is no help for ${topic}.` };
}
