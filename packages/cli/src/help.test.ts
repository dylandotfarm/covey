import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_USAGE, PERSON_USAGE, helpText, helpTopic, isCommand } from "./help.js";
import { ADMIN_USAGE } from "./admin.js";
import { SETUP_USAGE } from "./setup.js";

test("covey --help is short, starts with setup, and ends with where the rest is (#322)", () => {
  const lines = PERSON_USAGE.split("\n");
  assert.ok(lines.length <= 25, `covey --help has ${lines.length} lines`);
  const setup = lines.findIndex((l) => l.trim().startsWith("covey setup"));
  const tui = lines.findIndex((l) => /^\s+covey\s{2,}/.test(l));
  assert.ok(setup > 0 && setup < tui, "covey setup comes before the TUI");
  assert.match(lines.at(-2)!, /covey help agent/);
  assert.match(lines.at(-1)!, /covey <command> --help/);
  assert.doesNotMatch(PERSON_USAGE, /covey pr open|covey admin project/);
});

test("covey setup is not among the commands for a thread", () => {
  assert.doesNotMatch(AGENT_USAGE, /covey setup/);
  assert.match(AGENT_USAGE, /covey pr open/);
  assert.match(AGENT_USAGE.split("\n").at(-1)!, /COVEY_THREAD_ID/);
});

test("the help flag asks for that command's help, for every command", () => {
  assert.equal(helpTopic(["--help"]), "");
  assert.equal(helpTopic(["-h"]), "");
  assert.equal(helpTopic(["help"]), "");
  assert.equal(helpTopic(["help", "admin"]), "admin");
  assert.equal(helpTopic(["admin", "--help"]), "admin");
  assert.equal(helpTopic(["admin", "thread", "create", "x", "-h"]), "admin");
  assert.equal(helpTopic(["setup", "-h"]), "setup");
  assert.equal(helpTopic(["info", "--help"]), "info");
  assert.equal(helpTopic(["daemon", "--port", "3799", "--help"]), "daemon");
  assert.equal(helpTopic(["--no-local", "--help"]), "tui");
  for (const c of ["tui", "open", "daemon", "machines", "info", "update", "restart", "stop", "token", "setup", "issue", "pr", "review", "project", "env", "threads", "files", "answer", "check-in", "timer", "admin", "show", "forge", "events", "rule", "decide"]) {
    assert.ok(isCommand(c), c);
    assert.equal(helpTopic([c, "--help"]), c);
    assert.ok(helpText(c).ok, c);
  }
});

test("a help flag that is somebody else's word asks for nothing", () => {
  assert.equal(helpTopic([]), null);
  assert.equal(helpTopic(["setup"]), null);
  assert.equal(helpTopic(["env", "exec", "--", "ls", "--help"]), null);
  assert.equal(helpTopic(["admin", "thread", "send", "x", "--text", "--help"]), null);
  assert.equal(helpTopic(["nothing", "--help"]), null);
});

test("each topic prints its own text, and an unknown topic says so", () => {
  assert.equal(helpText("").text, PERSON_USAGE);
  assert.equal(helpText("admin").text, ADMIN_USAGE);
  assert.equal(helpText("setup").text, SETUP_USAGE);
  assert.equal(helpText("agent").text, AGENT_USAGE);
  const unknown = helpText("nothing");
  assert.equal(unknown.ok, false);
  assert.match(unknown.text, /no help for nothing/);
});
