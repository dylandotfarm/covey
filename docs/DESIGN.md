# covey design

## Goals

1. A TUI with projects on the left, threads under them, and many agents at once.
2. Claude Code via the official Agent SDK today; room for other providers later.
3. Tailscale as the primary remote story, with explicit machine selection.
4. Threads can move between machines.
5. Linux and macOS now, Windows later: Node only, no native modules.

## The rules the design follows

Server and protocol:

- Clients are command-in / event-out. Every command carries a client-minted `commandId`;
  the daemon keeps receipts so retries are idempotent.
- Every subscription starts with a snapshot, replays events after a client-supplied `seq`,
  then emits `synchronized`. Reconnects are gap-filling, not full refetches.
- Shell vs detail split: the sidebar subscribes to a light projection of all threads; only
  the open thread pays for message bodies.
- Session ids are minted by the client before the first turn, so the thread ↔ SDK session
  mapping exists before the SDK replies.
- Approvals are durable timeline items, not in-flight RPC state. `canUseTool` parks on a
  promise that a later `approval.respond` command resolves.
- Capability flags on `MachineInfo` instead of version sniffing.
- `MachineInfo.build` reports the daemon's commit and its commit date. The client compares
  it with its own to show which machines run older code. Nothing branches on it: what a
  daemon can do is still a capability flag, and the field is optional so an older daemon
  stays legal.

TUI:

- Palette discipline: three text tiers over a near-black ground, one accent, one colour per
  state. Only the composer has a box border. Tool calls are single lines.
- Three kinds of message, told apart by where they sit before they are read. The agent's
  prose runs the width of the pane. The reader's own words are a tinted block against the
  *right* edge, hugging their longest line — "yes" is a small block, not a bar. A message
  covey wrote itself — the news from a watched pull request — keeps the left edge, takes a
  ground of its own, and carries a rail and the word `covey`, because two near-black
  grounds are one colour on a terminal that has 256 of them.
- Eight themes, picked in this client's own settings panel. See *The machine control panel*.
- Pulsing status dots on threads; a collapsed project shows an aggregate dot.
- Per-thread composer drafts, XDG paths on Linux.

What we deliberately did **not** do:

- The "threads never move between machines" rule that comparable clients apply (see below).
- A refetch of the whole read model on every event, and an unvirtualised transcript. The TUI
  applies events incrementally and renders only visible lines.
- Effect-TS, event sourcing with projectors, and the ~150-method RPC surface. This is a
  from-scratch tool; the wire protocol is 17 methods and two event streams.

## Renderer choice: Ink, not OpenTUI

OpenTUI is the obvious alternative, but it needs Bun or Node ≥ 26.4 and ships native Zig
binaries per platform. The goals say Node, cross-platform, and light. Ink 7 is pure JavaScript,
runs on Node 22+, and is what Claude Code itself is built on. The cost is that Ink has no
scroll container, no native markdown/diff widgets, and paints nothing under absolutely
positioned boxes. We handle that by:

- rendering timeline items to styled lines in pure code (`packages/tui/src/lines.ts`), so the
  transcript is a virtualised window over a line array with exact scrolling;
- anchoring that window to the line under its top row while a reply streams
  (`packages/tui/src/scroll.ts`), so the transcript growing at the bottom does not move it;
- rendering overlays in place of the transcript rather than floating them;
- a small markdown-lite formatter (fences, headers, bullets, inline code, bold).

If the look ever becomes the priority over portability, the store/client/protocol layers are
renderer-agnostic and an OpenTUI front end could replace `components/`.

## Processes

```
  ┌──────────── machine A ────────────┐        ┌──────────── machine B ────────────┐
  │ covey (TUI)  ──ws──▶ coveyd ──▶ claude │        │            coveyd ──▶ claude       │
  │                        │ sqlite  │        │              │ sqlite             │
  └────────────────────────┼─────────┘        └──────────────┼────────────────────┘
                           └───────── tailnet ws ────────────┘
```

- **Daemon** (`packages/daemon`): one per machine, long-lived, owns the SQLite db and the
  Claude subprocesses. The TUI can come and go; turns keep running.
- **TUI** (`packages/tui`): connects to N daemons. One `MachineClient` per daemon owns the
  reconnect loop, the shell subscription and at most one thread subscription.
- **CLI** (`packages/cli`): `covey` opens the TUI and spawns a detached local daemon if the
  health check fails.
- **Client** (`packages/client`): the one `MachineClient`. It owns the reconnect loop, the
  shell subscription and at most one thread subscription. It runs in node and in a browser,
  so the TUI and the web client speak to a daemon through the same code.
- **Web** (`packages/web`): the phone's client. The daemon serves it; see below.

## Persistence

`node:sqlite` (bundled with Node 22.5+), WAL mode. Tables: `projects`, `threads`, `items`
(timeline), `shell_events` and `thread_events` (bounded replay logs with `seq`),
`command_receipts`, and `transcripts`.

`transcripts` is the interesting one: it is an SDK `SessionStore`. The SDK mirrors every
JSONL transcript line into it after its own local write, and on `resume` it calls `load()`
and materialises a temporary JSONL for the subprocess. We key transcripts by **thread id**,
not by the SDK's default cwd-derived key, so the key is identical on every machine.

## Driving Claude

The engine talks to an agent through one interface, `AgentSession` in
`packages/daemon/src/agentSession.ts` (#246). The session reports back through a
`SessionSink`. A backend (`AgentBackend`) makes sessions and states what the agent can do in
`AgentCapabilities`: resume from a transcript, report usage, take a plugin and a system
prompt, report its models, run background tasks, and the credential and usage-limit rules.
The engine reads each flag and takes the simpler path when it is false. For example, a backend
that cannot resume starts each session fresh, and a refusal from a backend with no
usage-limit rule is an ordinary failure. `engine.ts` imports the Claude backend in one place,
`claudeBackend.ts`, to build it when it is handed no other backend. Nothing else in the
engine names a Claude type.

The Claude backend is `packages/daemon/src/claude.ts`. One `query()` per thread with a streaming input iterable,
so successive turns reuse the subprocess. Options that matter:

- `includePartialMessages`: **always true**, because the SDK takes it at start time only.
  What each thread sees is decided in the daemon by `Thread.streaming`, which
  `thread.setStreaming` moves at any time — mid-turn included, with no restart. The palette
  holds the per-thread switch and the machine control panel holds the default for new
  threads (`machine.settings.defaultStreaming`, seeded by `COVEY_STREAM=1`).
  With streaming **off** the `stream_event` case drops everything but the `message_start`
  reset, so replies land whole, item ids come from the API message id (a replayed `assistant`
  message cannot duplicate rows), and the transcript shows a live activity row (spinner,
  elapsed, tool count, and whether the model runs a tool or writes text) so the wait is
  legible. With streaming **on** the deltas fold into the same item id and are re-sent with
  accumulated text (throttled to ~60 ms), and the final `assistant` message reconciles the
  blocks authoritatively. The whole-item re-send contract is the same either way — there is
  still no delta channel.
- `sessionId` on first start, `resume` afterwards (decided by whether a transcript exists).
- `canUseTool`: creates an `approval` item (or a `question` item for `AskUserQuestion`),
  sets thread status to `waiting`, and awaits the user's command. "Always allow" returns the
  SDK's own `suggestions` as `updatedPermissions`. For `AskUserQuestion` the original tool
  input is kept on the pending record and passed back untouched: `updatedInput` is validated
  against the tool's own schema, which requires at least one question, so it cannot be
  rebuilt from our timeline item. The answer goes in `answers` (keyed by question text), or
  in `response` when the user typed something other than one of the offered options.
- `allowDangerouslySkipPermissions` is always `true`. It is a start-time-only consent flag,
  not an override — the SDK refuses to select `bypassPermissions` without it, so deriving it
  from the initial mode would make a live session started in `default` impossible to switch.
  Behaviour is governed entirely by `permissionMode`, which we can change at runtime.
- New threads take their permission mode from the user's own settings
  (`permissions.defaultMode`, user → project → local). The SDK does *not* apply that itself:
  omitting the `permissionMode` option yields `default` no matter what settings say, so
  without this a user configured for `bypassPermissions` would still be prompted for
  everything. An explicit choice (shift+tab, or the palette) wins and is remembered as the
  default for subsequent threads.
- `settingSources: ["user","project","local"]` and the `claude_code` system prompt preset, so
  the user's CLAUDE.md, hooks and MCP config apply exactly as in the CLI.
- Tool results arrive as `user` messages with `tool_result` blocks and are joined to the tool
  item by `tool_use_id`.

## Driving another agent over ACP (#250)

The second backend is `acpBackend.ts`. It drives any agent that speaks the Agent Client
Protocol (ACP): JSON-RPC 2.0 on the agent's stdio, one message on each line. OpenCode, Goose,
Gemini CLI and Qwen Code speak it, and Codex speaks it through the `codex-acp` adapter.
`acpAgents.ts` holds the list: an id, the binary, and the arguments that start ACP. A thread
names its agent at `thread.create` with `agent`, and the daemon stores it as
`Thread.provider: "acp"` and `Thread.agent`. A thread keeps its agent for good.

The rules:

- **Covey starts the agent the user installed**, as it does with Claude Code (#245). It looks
  for the binary again at each session start, on the PATH and then in the places installers
  use. Covey ships no agent and holds no agent's credentials. Each agent logs in with its own
  flow. When an agent answers `session/new` with the code for "log in first", the error names
  the agent and its login methods.
- **The engine picks the backend for each thread** (`backendFor`) and reads the capability
  flags of that backend. The machine-wide work stays with Claude Code: the models query, the
  credential watch, and the token refresh. A credential rotation cycles only the sessions of
  a backend with `credentials`.
- **Model defaults belong to Claude.** The project and machine defaults are Claude model
  names, so a backend without `models` gets only the thread's own model. The ACP session puts
  that model on the agent through the agent's model config option. Goose reads its model from
  the environment, so `openrouter/qwen/qwen3-coder` becomes `GOOSE_PROVIDER` and
  `GOOSE_MODEL` at the start. A key for a model service, such as `OPENROUTER_API_KEY`, is an
  ordinary covey secret. It reaches the agent in the environment, as it reaches Claude Code.
- **The preamble reaches every agent.** An ACP agent takes no plugin, so it cannot load the
  `/covey` skill by name. The engine sends it the preamble with the path of `SKILL.md` in it
  (`preambleWithoutPlugin`). The session sends the preamble as the system prompt when the
  agent offers `sessionCapabilities.systemPrompt`. Otherwise the preamble goes in front of the
  first message of a new session. The `covey` command works for any agent with a shell,
  because it reads `COVEY_THREAD_ID` from the environment.
- **A released session comes back.** Covey writes the agent's own session id into the
  thread's `transcripts` row, so the engine's resume test finds it. The next session asks the
  agent for `session/load` and ignores the history that the agent replays. An agent that
  cannot load a session starts a new one, and a note says that the earlier conversation is
  gone.
- **Approvals.** `session/request_permission` becomes an `approval` item. "Always" is offered
  only when the agent offers `allow_always`. A deny picks the agent's `reject_once`. When an
  agent has a mode that matches covey's permission mode (`plan`, `yolo`, `autoEdit`), covey
  sets that mode with `session/set_mode`. When it has none, covey answers for the agent:
  `bypassPermissions` allows each request, `acceptEdits` allows file changes, and `plan`
  refuses every change.
- **What ACP does not give.** ACP v1 reports no token counts, so a turn has no figures. There
  are no background tasks, so `turn.background` is refused with the agent's name. ACP takes
  no message into a prompt that runs, so a folded message goes as the next prompt of the
  same covey turn. After esc, the next message waits for the agent to answer the cancel,
  for `CANCEL_GRACE_MS` at most. An agent that ignores `session/cancel` would otherwise hold
  the thread busy until the session is released.
- **An archive stops what an ACP agent left running.** The archive rule finds a tool call by
  `CLAUDECODE=1`, which only Claude Code sets. So the ACP session puts `COVEY_AGENT` in the
  agent's environment, and every tool call inherits it. The agent itself carries the mark
  too, so the engine leaves its pid off the list (`AgentSession.pid`); the session's stop
  ends it. A helper that the agent starts for itself, such as a language server, is on the
  list and is stopped. It would outlive the agent otherwise.
- **The model defaults do not take an ACP thread's own model.** A project or machine model
  clears the model of each Claude thread inside it, so that thread follows the new default.
  An ACP thread does not follow those defaults, so `model.apply` leaves its model in place.
- **The plan** (`plan` updates) is one tool row for each plan, rewritten as the agent ticks it
  off. The agent's `/` commands go into the thread's menu.

`packages/daemon/test/fakeAcpAgent.mjs` is a small agent that speaks the protocol, and
`acp.test.ts` drives the engine against it through a real pipe.

## Session lifetime

A live session is a CLI subprocess that costs 270-390 MB of resident memory (measured on
macOS with SDK 0.3.265). Before this rule existed a session lived from the first turn of a
thread until the user stopped it by hand, so a machine that had run a dozen threads held
gigabytes for conversations nobody was reading, and the machine went into swap.

The engine therefore releases a session that nobody needs. Two rules, in this order:

1. **The timer.** A thread idle longer than `MachineSettings.sessionIdleMinutes`
   (default 120) loses its session. Idle means no command about that thread and no line from
   the agent.
2. **The budget.** While more sessions are live than `MachineSettings.maxLiveSessions`
   allows, the least recently used ones go. The default comes from the machine's own memory:
   a quarter of it at 250 MB a session, and never fewer than two. Nothing bounds it from
   above, because the memory is the bound — a cap of eight made every machine over 16 GiB
   hold the same eight sessions. The budget is a target, not a promise: a machine with more
   turns in flight than memory keeps every running turn.

A session is never released while it owes somebody an answer: a turn in flight, a tool
approval on screen, a question in front of the user, or a background task that still runs. A
thread that waits on an approval is idle by status, and the answer needs the same process, so
status alone cannot decide this. `ClaudeSession.busy` reports what the process itself is doing
and the thread row is read beside it.

A background task is the case the thread row cannot show at all. `run_in_background` and
ctrl+b end the turn and leave the work running, so the status says idle while a build runs.
The work is a child of the session subprocess and only that subprocess reads the
`task_notification` that ends it. Measured against a live daemon: a `sleep 100` handed to the
background died with the released session, its output file was never written, and the tool row
still read "running in the background" five minutes later. So a live background task holds its
session, and a task that never reports holds it for ever — 250 MB costs less than the build.

Nothing is lost. The transcript lives in the session store, keyed by thread id, so the next
message starts a new process with `resume` and the model reads the whole conversation back.
Measured: a resume costs about 0.3 s of start time on a 458 KB transcript, against 5 ms for a
process that is already up.

The two rules are not the same rule with two numbers, and the timer is the one that has to
justify itself. The budget is what bounds the memory: it releases a session as soon as the
machine holds more than it allows, whatever the timer says. So the timer only gives memory
back *under* that ceiling, and the section below is the price it pays for it — a session
covey starts fresh refreshes its own token and can live all day, and the resumed session that
replaces it holds a token it cannot replace and dies at that token's expiry. An idle release
therefore trades a session that would have lived for one with a deadline.

Two hours, because that is what the threads do. Measured over three days on one machine: of
the 31 idle releases whose thread spoke again, 25 spoke again within two hours, and the 6 that
did not came back after three hours or more. A limit of two hours keeps the session across the
pause a person takes — a build, a review, a meeting — and still releases the thread that was
left for the day. Fifteen minutes, the limit before this one, released a session 19 times in
those three days for a thread that came back inside the hour.

Both events are visible. The thread gets a note when its session goes, and another when a
turn starts one again, so a slow first reply reads as a resume rather than as a thread that
hangs. The daemon logs both lines, and `/health` reports `sessions: { live, limit,
idleMinutes }` — the number to compare a `ps` list against when a machine holds more `claude`
processes than this daemon started.

`COVEY_SESSION_IDLE_MINUTES` and `COVEY_MAX_LIVE_SESSIONS` seed the two settings for a machine
whose `daemon.json` says nothing. `sessionIdleMinutes: 0` keeps every session for ever. Both
limits are also rows on the machine control panel and on the web client's machine sheet, so
changing one needs neither an ssh session nor a restart — see *The machine control panel*.

## Credentials, and the 401 that follows a rotation or an expiry

Every session on a machine reads one credential store, and then holds its access token in its
own memory. The token lives about eight hours. Whichever process refreshes it first receives a
new pair, and the server revokes the old one. Every other live session now holds a token the
API refuses:

```
Failed to authenticate. API Error: 401 OAuth access token has been revoked.
```

Measured on 2026-09-18 against a daemon with six live sessions: the store changed at 21:09:20,
a session that started at 20:52 failed at 21:17, and a new process on the same credentials
answered at once. The process cannot recover. An SDK session has no terminal, so `/login`
answers `isn't available in this environment`, and every later message to that process fails
the same way — a thread where even a bare `ping` returns the 401.

A resumed session cannot refresh at all. The SDK resumes from covey's store by writing a
temporary config directory and copying the credentials into it, and the copy carries the
access token and **no refresh token** (`wnt` in `sdk.mjs` deletes it; measured on 2026-09-22
on six such copies in `/tmp/claude-resume-*`). So a resumed session dies when the access token
expires, whatever else happens:

```
Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.
```

A daemon that has run for a day holds only resumed sessions, so nothing on the machine
refreshes the store. Every new session copies the same expired token and fails the same way,
and every thread on the machine is stuck until a person runs `claude` by hand. That is what a
thread looked like on 2026-09-21: a merge landed, the next turn failed on `expired`, the
restart failed on `expired`, and the note said to log in, on a machine whose login was fine.

The daemon does not refresh the token itself, and never talks to the OAuth server. It asks
Claude Code to, in `auth.ts` and the engine.

1. **It knows this failure from a failure of the work.** The error text must name the
   credential *and* say that the credential was refused. `401` alone is a page a tool fetched,
   and `invalid` alone is most of what a model ever gets told.
2. **It knows when the token runs out, and it reads the last five minutes as gone.**
   `credentialExpiry` reads `expiresAt` out of the store: one number from `.credentials.json`,
   or from the keychain item on macOS, read the way the SDK itself reads it at every resume. A
   resumed session is recorded with the expiry of the token it copied. The sweep stops such a
   session once the token is inside the window, before a user types into it, and a message to
   one starts a new process instead.

   The window is `EXPIRY_MARGIN_MS`, and it is not a number covey chose. Claude Code refreshes
   the store when, and only when, `Date.now() + 300000 >= expiresAt` — read out of Claude
   Code 2.1.280. Ask earlier and the process answers without rotating anything;
   ask later and the token is already dead. So five minutes is both the soonest a refresh can
   be had and the least life worth giving a session that cannot refresh, and it moves only
   when that number in Claude Code moves.
3. **It refreshes before a session copies a dead token.** Before a process starts, the engine
   reads the expiry. When the token is inside the window, or when a session that read the
   store as it is now has failed on the credentials, `refreshCredentials` runs one fresh
   one-turn Claude Code process against the real store — no resume, no temporary directory, no
   tools, no transcript, one word from the cheapest model. That process holds the refresh
   token, refreshes the pair, and saves it where every later session reads it, exactly as
   under `claude -p`. Ten threads that fail at once wait on one refresh.
4. **It does not refresh ahead of the expiry.** Covey recovers from an expired token after
   a failure; it does not manage the token's life. A refresh is a rotation, and a rotation
   revokes what every live session holds, so a refresh nobody asked for is one more way to
   end a turn (#245).
5. **It stops the processes that hold the dead token.** The thread that failed loses its
   session at once. Every session that owes nobody an answer goes with it, because they hold
   the same token. A busy session stays: to kill a turn in flight costs more than the failure
   it saves, and that turn arrives here by itself if its own token is dead.
6. **It restarts the work, once, on the refreshed store.** A turn that had already written
   something gets `Go on from the point where it stopped`, because the transcript holds that
   work. A turn that died before its first word is sent again word for word, because "go on"
   means nothing to a model that never started. The second failure in a row is a note that
   names `claude auth login`, not a third process — a thread must not talk to itself while the
   credentials stay broken.

A refresh that fails on the credentials is a dead refresh token — a logout, a revocation, or
the end of its own life — and only `claude auth login` mends it. The note says so, and no
process starts, because one started now would fail the same way. A refresh that fails on the
network or on the model lets the session start anyway: Claude Code saves a refreshed pair
before it asks the model, so the store may well be fresh, and a token that is not fails on its
own and lands in the path above.

The sweep timer also reads a fingerprint of the credential store: the `mdat` attribute of the
macOS keychain item, or the size and time of `~/.claude/.credentials.json`. A fingerprint that
changed means a rotation, and the idle sessions then go before anybody types into them. The
attribute needs no keychain prompt and costs about 40 ms. The macOS item holds the MCP tokens
beside the account token, so an MCP login cycles the idle sessions too; that costs one resume.
A store this daemon cannot read gives `null`, the watch stays off, and the failure path above
still catches the fault.

One credential ends the race for good. `claude setup-token` issues a long-lived token, and a
daemon started with that token in `CLAUDE_CODE_OAUTH_TOKEN` never refreshes and never rotates.
That is a choice for the user, not a default: covey runs on whatever credentials Claude Code
itself runs on, and it keeps no token of its own.

## Remote access and auth

The daemon binds to the tailnet IPv4 by default (plus loopback), never `0.0.0.0` unless
asked. On WebSocket upgrade:

1. loopback → accept;
2. `?token=` or bearer matching the daemon's generated token → accept (non-Tailscale path);
3. source is a CGNAT/tailnet address → `tailscale whois --json <ip>`; accept iff the peer's
   Tailscale user id equals the daemon host's own user id.

`whois` runs through the CLI (with macOS App Store and Homebrew paths tried) so the same code
works on every OS; results are cached for a minute. Tailscale ACLs remain the outer wall.

## The web client

The TUI is the tool at a desk. On a phone a person wants less: which threads are busy, what
an agent said, an approval to answer, one new idea to type. `packages/web` is that, and the
daemon serves it beside `/health`, so a machine that runs covey already runs the page.

- **One machine serves it, and the control panel says which.** `MachineSettings.webEnabled`
  turns the routes on and off while the daemon runs; a daemon says no with a line that
  names the panel. A phone keeps one address, so the TUI's `setWebServer` stops the client
  on every other connected machine before it starts one, and names a machine it could not
  reach rather than pretend. `COVEY_WEB=1` seeds a daemon that has no TUI to turn it on.
- **The daemon serves files, and the WebSocket stays the one gate.** `web.ts` maps four URL
  prefixes to four directories and nothing else: `/` and `/static/*` to the page and its
  style, `/app/*` to the page's own modules, `/lib/protocol/*` and `/lib/client/*` to the
  two packages the page imports. The files carry no secret, so anyone the listener can hear
  may read them. Auth happens when the page dials `ws://` on its own origin, through the
  policy above: a tailnet phone passes `whois`, a LAN phone carries `?token=` on the page
  URL one time and the page keeps it in local storage.
- **The token moves between addresses by a tap, not by itself.** Local storage is per
  origin, and browsers partition what a cross-site frame can store, so the tailnet page
  cannot write the token into the LAN address for the reader. Instead `machine.access`
  hands any accepted connection the token and every address the daemon has
  (`addresses.ts`, which `covey info` prints too), and the gear on the page lists them as
  links that carry the token. A tailnet peer may hold the token because `whois` already
  says it is the owner; a loopback or token client holds it already.
- **No bundler.** `tsc -b` writes browser ES modules into `packages/web/dist`, and an import
  map in `index.html` turns `@covey/protocol` and `@covey/client` into URLs. The daemon test
  for the route fetches every module the page names and checks that each import is either
  relative or in the map, because a bare specifier the map does not know fails only in a
  browser.
- **One fold, no framework.** `state.ts` folds shell and thread events the way the TUI store
  does — whole items under stable ids — and node tests it. `render.ts` paints with plain DOM:
  the list is rebuilt per paint, the open thread keeps its skeleton because the composer
  holds the reader's text and keyboard, and each timeline row is keyed by item id and
  rebuilt only when the daemon re-sent that item. Events schedule one paint per animation
  frame, never a paint per event.
- **The `/` menu is a popover.** A draft that starts a command name opens a list over the
  bottom of the timeline, filtered on every keystroke; a tap or enter takes a row, the arrows
  move on a keyboard, escape shuts it until the name changes. The TUI draws the same list
  above its composer, because Ink cannot paint over the transcript, and both rank it with
  `commandMenu` in `@covey/client`, so the phone and the desk agree on what `/co` offers.
- **A phone sleeps.** The socket drops, the client dials its budget out and goes offline. When
  the page becomes visible again it retries, and the subscriptions resume from the seq the
  page holds, so what it missed is replayed rather than refetched.
- **Where a daemon listens is a setting, not only a flag.** `machine.settings { bind }`
  moves the listeners while the daemon runs: `main.ts` closes them and opens new ones
  through `EngineOptions.rebind`, and a bind that fails brings the old ones back before
  the error reaches the caller. The socket that asked stays open, because an upgraded
  connection is no longer the http server's to close; the daemon test proves both. A
  `--bind` flag still wins at start and is never written, so what the machine reports is
  where it listens, not what the file says.
- **The page dials every machine.** A daemon holds no list of the others; the TUI does. So
  `store.peersFor` builds the list for the machine that serves the page — every other
  machine, with a URL the phone can reach (a loopback entry becomes the machine's tailnet
  name), the server itself left out — and sends it as `machine.peers` when the web server
  starts there, when the machine list changes, and on every reconnect. The daemon keeps it
  in `daemon.json` and hands it back in `machine.access`. The page dials each one the
  way the TUI does, one `MachineClient` per machine, and groups projects across machines by
  repository the way the sidebar does. A machine that is down is a line on the settings
  page, not a banner: the banner speaks for the page's own connection alone. The list is
  every machine and not one fleet: a client shows the reader everything they have. Before
  fleets took the word this command was `machine.fleet`, which the daemon still answers so
  that an older TUI is understood.
- **Fleets keep two sets of machines apart.** One tailnet may carry the machines at
  work and the machines at home, and a reader needs them separate. A fleet is the name a
  machine answers with — `MachineSettings.fleet`, written from its control panel, `null`
  for the default fleet `covey` — so the terminal, the page and the phone all group it the
  same way, and no client can put one machine in two fleets. A client caches the last
  answer in `SavedMachine.fleet`, which is what holds a machine that is away in its own
  fleet instead of dropping it into the default one. The rules are
  `packages/client/src/fleets.ts`, pure and node-tested.

  The line is real and not a heading, which is the whole of why fleets exist.
  `projectGroups` pools a repository inside one fleet, so the same remote cloned at work
  and at home is two rows with two sets of threads; `ghMachines` and `listRepos` read the
  repository list from a `gh` in that fleet, because a work login lists work repositories
  and offering them at home is the confusion fleets remove; and `placementMachines` places
  a run's members inside the fleet its run is on. The sidebar gains one level of fold above
  the projects — a `fleet` row with its own projects and its own machines section — and
  **only when there is more than one fleet**, so a reader who never makes a second one sees
  the tree they have always seen, at the depth they have always seen it at. For the same
  reason the default fleet scopes no fold key (`fleetScope` is empty for it): a project's
  key is written into the client's config, and a key that changed would unfurl the whole
  tree the first time covey learned the word.
- **An issue or a pull request is a screen (#108).** A thread row and the thread header
  carry the issue the thread took and the pull request it opened as chips, and every `#N`
  in the transcript is a link. A tap puts the item on screen over the thread or the list:
  the state, the branch and the base, the checks as the gate folds them, the reviews, the
  comments, the body, and the thread that holds it. The bar under it does the standard
  acts: approve, request changes, comment, merge with a chosen method, close, reopen. The
  URL names it, `#/gh/<machine>/<project>/<number>`, so back and reload work. The daemon
  of that machine reads it with `github.item` and acts with `github.act`, each act on a
  host built for that one write (see *The loop*). A `#N` is a link only when the
  project's forge gives an issue address (#282, below). The TUI has no such screen: a `#N`
  there is an OSC 8 hyperlink to that address, `cmd+click` opens it in the browser, and the
  palette opens the thread's own issue or pull request. The gesture is the terminal's,
  not covey's: a mouse report carries a bit for alt and one for ctrl and none for cmd,
  and a macOS terminal keeps cmd for itself, so covey never sees that click. A plain
  click therefore keeps selecting text and names the gesture in the status line
  (`openGesture`), and `alt+click` stays as covey's own route for a terminal that knows
  no OSC 8.
- **`#N` and `!N` follow the forge (#282).** A forge preset gives the address of each
  in `forge.links` of its manifest: `issue` is the address of `#N`, and `change` is the
  address of `!N`. Each address holds `{n}` where the number goes, and may hold `{host}`
  and `{path}`, which the daemon fills from the project's repository identity
  (`github.com/owner/repo` gives `github.com` and `owner/repo`). An address with a
  literal host links only a project on that host. The built-in GitHub preset gives
  `https://github.com/{path}/issues/{n}`, which GitHub also answers for a pull request.
  The local preset gives none, so `#N` in a project with no forge is text. A key that is
  absent means no link. The daemon sends the filled addresses as `Project.links`, and
  `forgeForms` in `@covey/client` turns them into forms that `findReferences` reads
  beside the reference forms of the extensions, so the three clients find the same
  tokens. A GitLab extension, for example, gives:

  ```json
  "forge": {
    "links": {
      "issue": "https://{host}/{path}/-/issues/{n}",
      "change": "https://{host}/{path}/-/merge_requests/{n}"
    },
    "verbs": { … }
  }
  ```

- **Media is inline, and a private attachment loads (#110).** `markdown.ts` makes an
  `![name](url)` and GitHub's own `<img src>` an image, and a video URL or a bare user
  attachment on a line of its own a video with its controls; the style sheet caps both at
  40% of the screen, and a tap on an image opens it full size over the page. GitHub serves
  `github.com/user-attachments/assets/<id>` only to a request with the account's token:
  404 without one, 302 to a signed link on its store with one, good for five minutes and
  then served to anyone. A phone's browser holds no GitHub token, and the daemon holds one
  through `gh`. So an attachment loads from `GET /media?url=…` on the page's own origin:
  the daemon authenticates the request the way it does the socket, refuses any host but
  the two GitHub uses (`media.ts`, `mediaTarget`), asks GitHub with the token, and answers
  the phone with the same redirect. The bytes never pass through the daemon, a range
  request for a video goes straight to the store, and the browser keeps the answer for
  four minutes. The route is on only with the web client. A LAN page puts its token on
  the media URL; a tailnet or loopback page needs none.
- **Not yet:** runs, moving threads, attachments, and push notifications. The last needs a service worker, which needs a secure context, which
  `http://100.x.y.z` is not; `tailscale serve` can front the daemon with HTTPS later.

## Moving a thread between machines

Comparable clients forbid this. With the SDK's pluggable session store it is a data copy:

1. TUI asks source daemon for `thread.export`: thread row, timeline items, and every
   transcript subpath (main + subagents). Refused while a turn is running.
2. TUI hands the export to the destination daemon's `thread.import`, with a project id when
   the operator picked one. Otherwise the daemon uses its project for the same repository,
   and makes one — a clone — when it has none. Transcript `cwd` fields are rewritten to the
   thread's new worktree.
3. TUI calls `thread.markMoved` on the source; the old row becomes a tombstone pointing at the
   new machine + thread id and rejects further turns.
4. The next turn on the destination resumes via `SessionStore.load()`. Verified: the resumed
   session recalls earlier tool calls and reports its new working directory.

The client brokers the transfer, so a move needs no login between daemons.

## Copies of the fleet's conversations

A conversation lives on one machine. When that machine goes away, the reader must still read
the conversation and go on with it on another machine. A move cannot do that, because a move
asks the source. So each daemon keeps a copy of every conversation of its fleet before the
machine goes.

**The daemon makes the copy, not a client.** A client is closed for most of the day, and the
copy must be there in the hour when the link fails. So this is the second place where a daemon
dials a daemon, after the relay of a question. It reads and does not write, except to settle.
It stays in the fleet, because the conversations of work must not lie on a machine at home.
The peer list is the one the terminal gives each machine.

**What moved.** `sync_heads` has one row for each thread and each project, and triggers in
SQLite keep it. `rev` counts over the whole table, so one number is the cursor for "what
changed since". `epoch` moves when a row is deleted, for example by a revert or a `/clear`,
and the reader then starts that thread again. In one epoch the cursor of a part is the
`rowid`, because `INSERT OR REPLACE` gives a row a new, higher one. Each machine is asked every
ten seconds, and the answer on a database that did not move is one index lookup.

**What a copy holds.** It holds the rows of the projects and the threads, every item of the
timeline, and the main transcript of each live thread. That transcript is what lets the model
remember. It does not hold the lines of subagents, which are most of the bytes and whose
answers are in the main transcript. It does not hold the transcript of a thread that was
archived before the copy began. On the machine this was designed on, that is about 900 MB of a
database of 5 GB, and gzip halves the transcripts. Items and transcripts are redacted before
the source stores them, so no secret crosses, and no secret comes with a conversation.

**Read.** A client that cannot reach a machine asks the others with `copy.status`, and takes
the copy on its own machine first, then the newest one. `copy.shell` gives the rows for the
lists, and `copy.thread` the pages of one conversation. The rows stand where the machine's own
would, so the lists look as before, and the machine says `offline · copy`.

**Continue.** A message to a machine that is away waits in the outbox, as before. Then the
client asks once whether to go on where the copy is. Covey never does it alone, because a link
that is down for a minute would make two conversations of one. A yes makes an ordinary export
from the copy and imports it. The thread gets a worktree on its branch when the branch is on
`origin`, and a new branch when it is not. The first turn starts with a preface that names the
other machine and says what did not come: commits that were not pushed, and files. The model
has its whole memory of the work, so it can make them again.

Two machines can hold a copy of one machine that is away. So a daemon also reads
`continuedFrom` in its copies of the *other* machines. A conversation that one of them
continued is painted as moved there, and `copy.continue` refuses it and names that machine. A
thread that `diverged` or that the reader archived does not count, so its conversation can go
on here a second time. An item id is unique in the whole database, so an import gives a new id
to each item that a thread here holds already, and the first thread keeps its rows.

**Settle.** When the other machine answers again, the daemon that continued tells it with
`copy.settle`:

| The other machine | The answer | What stands |
| --- | --- | --- |
| did nothing more in the thread | `moved` | The new thread. The old row points at it. |
| worked on after the copy | `diverged` | Both, with a note on each. |
| runs a turn now | `busy` | The daemon asks again. |
| gave it to a third machine, or deleted it | `gone` | Both new threads, with a note that names the other one. |

The last case happens when two machines continued one conversation and neither saw the other.
The first to settle has it, and takes the watch over. The second takes no watch over.

A chat has one holder for each scope, so a chat is `moved` in the first two cases, and in the
last one the second machine puts its own away. Its hidden
project gets `movedTo` and no longer counts as the holder. The watch of a pull request starts
on the new thread when the old one is put away, so two machines never watch for one thread.
A daemon with `keepCopies` off still dials a machine that must hear of a conversation.

**What this does not do.** A machine that was never connected while the other one was up has no
copy. The last ten seconds before the link failed can be missing. `covey sync` prints how new
each copy is.

## Protocol

`packages/protocol/src/index.ts`. JSON over one WebSocket. Requests `{id, method, params}`,
responses `{id, ok, result|error}`, pushes `{push, subscriptionId, event}`. Methods: `hello`,
`ping`, `shell.snapshot/subscribe`, `thread.snapshot/subscribe`, `unsubscribe`, `command`,
`thread.export/import/markMoved`, `models.list`, `project.git`, `turn.diff`,
`machine.source/update/restart`, `run.issues/pullRequest`,
`run.gate/memberDiff/queue/merge/audit`, `thread.openPullRequest`,
`thread.commentPullRequest`, `thread.showFiles`, `github.item/act`, `secrets.list/env`,
`terminal.open/input/signal/resize/close`.

### Both ends ask whether the socket is alive (#217)

A computer that goes to sleep leaves its socket half open: neither end receives a FIN,
both kernels keep the connection in `ESTABLISHED`, and `readyState` reads `OPEN` for as
long as anybody cares to look. So each side asks, and each asks in the way that is free
on its own side.

The daemon pings every 20 s and terminates a connection that misses the next pong. A
protocol ping fits here because every client runtime answers one with nothing written and
no version to agree on. The client cannot use the same route — a browser and React Native
can neither send a ping frame nor see one arrive — so `MachineClient` sends the `ping`
**request** every 10 s, and only on a connection with no traffic of its own. Two beats of
silence and it drops the socket itself rather than waiting out a close handshake the other
end will never finish, which takes the ordinary reconnect path and rejects the calls that
were waiting.

The client reads *any* answer as proof of life, including the `unknown_method` a daemon too
old to know the method gives back, so `ping` needed no protocol version bump. This is not
the heartbeat #68 declined: that one was a background probe against a machine covey had
given up on, and this one runs only while covey calls itself connected.

## A shell in the thread's directory (#10)

`ctrl+\`` replaces the transcript with a shell standing in the thread's working
directory, so a `git status` or an `ls` costs no second window. The diff panel is the
precedent: Ink cannot paint under `position="absolute"`, so a pane replaces the one
beside it.

**The shell runs on the daemon's machine.** The thread's directory is a path there, and
in the normal setup the client is a laptop somewhere else, so a shell the client spawned
would open in the wrong place. The bytes cross the socket covey already has:
`terminal.open` opens and subscribes in one call, `terminal.input` sends a line,
`terminal.signal` interrupts, `terminal.resize` says how wide the pane is and
`terminal.close` ends it. The push carries no seq and no replay, because a stream is not
a timeline — what a reader who comes back needs is the screen, and `terminal.open` hands
back `scrollback`.

**There is no pty.** `node-pty` is a native module, this repository blocks install
scripts, and node ships no pty of its own. So `packages/daemon/src/terminal.ts` drives
bash through pipes, which is enough for `git status`, `ls` and `pnpm test` and is not
enough for `vim`. Three things that costs, each answered rather than left for the reader
to discover:

- **No prompt.** A non-interactive shell prints none, so covey draws its own and the
  driver reports `$PWD` after every command — which is also how a `cd` shows on screen.
- **No ctrl+c as a character.** There is no terminal to turn the key into one, so
  `terminal.signal` sends the real signal to the running command's process group.
- **No colour.** A tool that sees a pipe turns colour off, so `shellEnv` asks for it back
  by name, `color.ui=always` included.

The arrangement that makes it work is four pipes. Commands go in on **fd 3**, the exit
status and the directory come back on **fd 4**, and fd 0 stays the *command's* standard
input — so `read` works, a `y/n` prompt can be answered, and a command that reads stdin
cannot swallow the command queued behind it. Three details in the driver are each one
character from a defect a reader finds with their finger, and the comment above `DRIVER`
names all three: `eval` runs in the shell itself so `cd` lasts; `trap ':' INT` keeps the
shell alive through the signal that kills its child, where `trap '' INT` would be
inherited as ignored and kill nothing; and a `read` cut short by that signal returns a
status above 128, which has to be told from the 1 that means the pipe closed, or a ctrl+c
pressed at an idle prompt ends the shell.

**One shell per thread, and the panel does not own it.** Shutting the panel keeps the
shell: the directory the reader walked to and the build they left running are still
there, and only ctrl+d lets go. It dies with the thread's worktree, with the thread, and
with the daemon. `MAX_TERMINALS` bounds how many a long-lived daemon accumulates, and the
one closed is always one that is running nothing.

**The shell gets no secrets.** The agent needs them and covey takes them back out of
everything it writes down; a reader needs none of them to run `git status`, and every
value in an environment is one more way for a value to reach a screen. A reader who does
need one types `covey env exec -- …` in this very shell, which works because the shell is
on the machine that holds the secret. The output is redacted like a timeline item anyway.

**The client reads the escapes rather than passing them on.** Ink measures the string it
is given, so an escape left in the text would be counted as printable columns and the
frame would be laid out too wide — the same trap `Span.link` and `media.ts` exist to
avoid. `packages/tui/src/ansi.ts` turns them into `Span` fields, which the transcript's
own renderer paints and `selectedText` copies. It is a *scrolling log* and must not grow
into an emulator: SGR, `\r`, `CSI K`, `\b` and `\t` are honoured, because that is what a
build writes on its way past, and every cursor move is dropped.

`ctrl+\`` needs no ctrl fallback, unlike covey's cmd bindings. Under the kitty protocol
it is codepoint 96 with the ctrl modifier; without it the terminal sends a bare NUL, and
Ink's legacy parser turns a control byte into `String.fromCharCode(b + 96)` — which for 0
is the backtick. Both routes arrive as `` input === "`" `` with `ctrl`. The one cost is
that a terminal with no kitty protocol sends the same NUL for ctrl+space.

## A command from the composer: `!ls`

A draft that starts with `!` is a command, not a message. `!ls` runs `ls` in the thread's
directory, on the daemon's machine, and the agent hears what it printed as a turn of its
own. The thread's shell above is for a reader who wants to work at a prompt; this is for
one command in the middle of a conversation, and for the one program the shell cannot
run: `!claude /login`, which is how a machine gets its Claude Code login without anybody
opening a terminal on it.

**A `!` command gets a pty.** The shell's pipes cannot run `sudo`, a `[y/N]` prompt that
checks for a terminal, or anything that draws a screen. Node has no pty and `node-pty` is
native, so `packages/daemon/pty/covey-pty.py` makes one with the Python standard library:
no build step, a separate process, and nothing loaded into the daemon. It reports two
things the daemon cannot see through pipes — how the program ended, and what the program
does with the keyboard (`cooked`, `noecho`, `raw`) — on a pipe of its own. A machine with
no `python3` still runs the command, through pipes, as the shell does.

**The daemon keeps a screen, not a log.** `packages/daemon/src/shellRun.ts` feeds the bytes
to `@xterm/headless`, a terminal emulator in pure JavaScript, so the text covey keeps is
the text the reader saw: a progress bar rewritten with `\r` is the line it ended as, and a
tool that redraws is what it drew last. That text goes into a `shell` item four times a
second while the command runs, so every client paints it live, and the whole of it, up to
`SHELL_OUTPUT_CHARS`, goes into the item at the end.

**Covey keeps what the program showed, never the keys as such.** What the reader typed is
kept only where the terminal showed it — an answer at a `[y/N]` prompt is on the screen —
and three rules keep a secret off it:

- `noecho` is a password prompt. The terminal shows none of the answer, so the screen
  holds none of it, and the output is kept.
- `raw` is a program that reads each key and draws its own screen. It can draw what the
  reader types — a pasted token, a login code — so covey keeps none of its output, and
  the item says `drew`. The same holds for a program that used the alternate screen,
  which covey reads at the escape sequence and not after the chunk, because a program can
  enter that screen and leave it inside one write.
- What goes to the agent is built from the stored item, which `persistItem` has already
  redacted.

**The pane is the daemon's call, and the reader's to override.** `panel` goes true when
the program needs the keyboard: `raw`, `noecho`, the alternate screen, or a cursor that
has sat after some text for `PROMPT_STALL_MS` — a `[y/N]` prompt reads the keyboard with
echo on, so the modes cannot tell it from a build that is thinking, and the screen can.
The terminal client then paints the program's own screen in place of the transcript
(`TermScreen`, the same emulator), sends every key to it as the bytes an xterm writes,
and keeps one key for itself: ctrl+\`, which puts the screen away without ending the
command and brings it back. esc is not that key, because esc is vim's.

**The agent hears of it as a turn, and the item stands where the message would.** covey
writes no user message for it; the `shell` item is the record, and it carries the turn it
started. A turn that is running reads it at its next tool boundary, as a message typed
mid-turn does. A thread that is archived or deleted ends the command and tells the agent
nothing, because nobody is left to read it. One command runs at a time per thread: a
second would share the reader's keyboard with the first.

**The page and the phone run a command too (#253).** A command that only prints needs no
emulator: its text arrives in the item, and every client paints the item. A command that
takes the panel shows its screen in place of the transcript — xterm.js on the page, loaded
through the import map the first time a command needs it, and `@xterm/headless` on the
phone, painted as one `<Text>` per row (`mobile/src/termScreen.ts`). Under the screen are
the three things a phone has no other way to do: a bar of the keys it has no key for, a
line to type or paste into, and the web addresses on the screen as buttons. Those three are
the whole of a login: a menu walked with the arrows, an address to open, and a code to
paste back. The rules the clients share are `client/src/shellPanel.ts`:

- `terminalLinks` joins an address across rows. Claude Code is built on Ink, and Ink breaks
  a long address with a cursor move rather than with the terminal's own wrap, so no
  emulator can join the rows. A row that an address fills to the right edge continues on
  the next row. The OSC 8 hyperlinks in the stream count as well.
- `pasteData` puts the line inside the paste markers when the program asked for them, and
  the enter goes in a second write. A program that reads text and enter in one chunk can
  take the enter as part of the paste.
- `RunAttach` drops every byte until `shell.attach` answers. The answer holds everything the
  command wrote up to the subscription, and a socket keeps its order. So a push that comes
  before the answer is already in the scrollback, and painting it would draw it twice.

**Every client attaches the same way, whoever started the command.** The client calls
`shell.attach` and builds the screen new from the scrollback. A command started from the
phone therefore shows in the terminal client, and a page opened while a login waits shows
the login. A socket that comes back holds no subscription to the stream, so each client
attaches again on reconnect. Without that, the screen froze where the old socket stopped,
while the program went on. The terminal client attaches in `reattachRun` and `adoptRun`.

**One client sets the size of the pty, and every client paints at that size.** A command
has one pty and any number of clients. When every client sent its own size on attach,
the last one won, and every other client painted output drawn for another width. The
daemon now sends a `resize` event on the stream when the pty changes size, and each
client resizes its screen to it. `RunSizing` says which client sends a size: the client
that started the command, or the client the reader last typed into, because that is the
screen they use. Attaching, reconnecting and a window that changes size send nothing
from any other client. A screen smaller than the pty clips it in the terminal client and
scrolls it on the page and the phone.

The phone paints every space of a row as a non-breaking space. A row is one line that must
not wrap, and react-native-web sets `white-space: nowrap` on such a line, which collapses
ordinary spaces: the indent a program drew went, and a blank row took no height. The
package `@xterm/headless` names a `module` file that it does not ship, so `metro.config.js`
sends the name to the CommonJS build that it does ship.

## Secrets: an environment the agent uses and never reads

An agent needs credentials to do real work. Paste one into the composer and it is in the
transcript, in the database, in every export, and in the context of every later turn. So
covey holds the value and hands the agent the name (#126).

A **project** holds a set of names and values. A **thread** may hold its own, which hide the
project's names of the same spelling. `e` on a sidebar row opens the editor: the project row
for every thread of the project, the thread row for one thread. The value is typed masked and
is never painted again — there is nothing to paint it from, because no client keeps one.

A value goes to three places and no others:

1. **The environment of the Claude session.** `Engine.startSession` merges the two scopes and
   hands them to `ClaudeSession`, which puts them in `options.env`. A tool call reads
   `$STRIPE_KEY` the way it reads `$PATH`. A secret may not take a name covey sets itself or
   the session needs (`secretKeyError`): `PATH`, `HOME`, anything starting with `COVEY_`.
2. **The redactor** (`redact.ts`). Every timeline item and every transcript line the daemon
   stores passes through it first, and a value it finds becomes `[secret]`. That covers a
   stray `printenv`, a script that echoes its own command line, a library that logs the
   header it sent. The SDK's own transcript is redacted too, because that is what a resumed
   session reads back.

   **The marker names no secret.** It read `[secret NAME]` until a reader saw covey's own
   watch news come out as `https://github.com/[secret OWNER]/app/pull/37`: a marker says a
   value stood in this exact place, so a reader who can work out what stood there has the
   value, and the name told them which secret it was. Anybody can look that repository up.
   Note which way it runs — a credential is never recoverable from the words around it and a
   value that is also ordinary text always is, so the naming gave away exactly the values
   the length rule protects least.

   **Every value is looked for, whatever its length.** A floor of eight characters was a
   promise the secrets panel made and covey did not keep: a four-digit `PIN` went into the
   transcript with nothing said about it. Below `WHOLE_TOKEN_BELOW` a value is replaced only
   where it stands as a whole token, which is what makes that bearable — `1234` inside
   `some/path/1234/world` is a piece of a path, and replacing it costs the reader a line
   they need while telling nobody anything. The cost lands on a value that is an ordinary
   word: set `ENV` to `prod` and the word `prod` is a marker in prose too, which the panel
   now says.

   **Covey's own bookkeeping is held out of the way.** `redactor` takes a `keep` list, and
   `Engine.redact` fills it from `repositoryNames`: the repository's host and path, in both
   spellings and in the remote's own case. The `projects` table carries them in the clear,
   so a value standing inside one of them is left there and the URL above is a link again.
   Never the remote URL itself — `remoteForms` answers `null` for
   `https://token@github.com/org/repo.git`, so `Project.remoteUrl` records that URL whole,
   and vouching for it would write the token into every `git remote -v` a thread's shell
   ran. This is `keepFilePaths`' rule for a text covey wrote rather than for a field, and
   the two overlap without being one decision: this one says the repository's name is
   public, that one says a file covey put in the store is covey's own.
3. **`covey env exec`**, over loopback. `secrets.env` is the one call that answers with a
   value and the one a token does not open — the server allows it on a loopback connection
   alone, which is the only fact about a connection the daemon works out for itself.

`covey env` lists the names and where each comes from. That is what the agent reads, and the
`/covey` skill tells it so. Setting a secret releases the thread's session if it is idle, so
the next turn starts with the new environment; a session in the middle of a turn keeps what
it started with and the thread is told.

This is not a secret manager and not a sandbox. An agent told to print a value can print it
to the screen of the tool that runs it. The promise is narrower, and worth stating plainly:
covey does not write the value down, and it takes the value back out when something else
does. The database is `0600` and its directory `0700`, because that is where the values live.

A moved thread arrives with its names dropped and a note that says which ones went: a value
never leaves the machine that holds it.

## Shared folders: files that threads share and git does not hold

A thread of a repository works in its own worktree. A file that git must not hold therefore
reached no other thread. Covey keeps plain folders for such files, outside every repository:

```
~/.covey/shared/projects/<project id>    every thread of one project
~/.covey/shared/fleets/<fleet>           every thread of the machine's fleet
~/.covey/shared/covey                    every thread of covey
```

The daemon makes the folders and names them in three places: the environment of each session and
of each reader's shell (`COVEY_FILES_PROJECT`, `COVEY_FILES_FLEET`, `COVEY_FILES_COVEY`), the note
in the system prompt (`sharedNote`), and `covey files`. A session gets access to them through the
settings key `permissions.additionalDirectories`. The SDK option `additionalDirectories` is not
used. It loads the skills, commands and agents under `.claude/` of each directory, so one thread
could give a skill to every other session.

The project's folder is named by the project's id. A rename, and a local project that becomes a
repository, both keep it. `project.delete` leaves the folder on disk, as it leaves the clone. A
machine that moves to another fleet reads the folder of that fleet, and the old folder stays.

### The sync

Each machine holds its own copy, and `covey files sync` brings two copies together. The CLI dials
the other machines, as `covey threads` does, so no daemon dials a daemon. The covey folder goes to
every machine. The fleet folder stays inside the fleet. A project's folder goes to the machines
that hold the project, and only when the caller names it.

After a sync, both daemons record the hash of each file they hold in common. That record tells an
edit from an old copy, and a deleted file from a file that one side never had. The rule is
`planShared` in `@covey/client`:

- One side changed the file: the change goes to the other side.
- One side deleted it and the other did not change it: it is deleted on both.
- One side deleted it and the other changed it: the changed file stays.
- Both changed it: both versions stay on both machines, and the second gets a name such as
  `notes.from-box.md`.

Five guards stand between a sync and a lost file:

- A record counts only when both sides hold the same one. A machine that was installed again has
  none, so its empty folder deletes nothing.
- Covey marks each folder with a random id in the file `.covey-folder`, and keeps the id beside
  the records. A folder with another mark, or with none, forgets its records. The absence of the
  folder is not the test, because a session holds the path and may make the folder again before
  covey looks. To delete the files everywhere, delete what is in the folder and keep the mark.
- A write names the hash that the caller read, and the daemon refuses it when the file changed.
- A daemon keeps the record of a sync only when the folder and the last record are still the ones
  that the sync started from.
- A file that a sync cannot carry is named and never reads as deleted. These are a file over 8 MB,
  a link, a git repository, and a file that covey cannot read.

A git repository inside a shared folder is left out whole, with its working files. When the shared
folder is itself a repository, the sync of that folder stops and says so.

The chat about a project shares the folder of that project. The covey chat and a fleet chat each
have a project folder of their own that no other thread reads. `covey admin chat move` does not
carry it, and `--project` does not reach it, because one machine holds the chat's project. Keep
such files in the chat's directory.

A path from the wire never leaves the folder, and covey follows no link inside it. The socket is
the gate, as it is for `thread.readFile`. The files are not secrets: covey stores them as they are
and copies them as they are, so a credential belongs in `covey env`.

## Runs

A **run** is a named group of threads with one goal: one request from the operator becomes
many threads across many machines, each with one task, tracked to a finish. Call it a run —
it has a beginning, an end and a result.

### Where a run lives

The record is **daemon state**, on the daemon the operator started the run from: a run
outlives a client restart, so it cannot live in the TUI's config. It is one JSON row in the
`runs` table, sent whole in `ShellSnapshot.runs` and re-sent whole on every change as
`run.upserted` — the same rule timeline items follow, so a client that reconnects mid-run
sees what one that watched throughout does.

A run is **dispatched by the client**, because a daemon holds no connection to another
daemon. Only the TUI has one to every machine. So the daemon stores and fans out, and the
client places, creates the threads, sends the briefs and patches each member's row.

A member carries `review`, which issue #45 owns: gates, the conflict queue and the merge
order attach there. Dispatch and tracking carry that field and never read it.

### What placement uses

`MachineCapabilities` says nothing a run can place work with. `MachineInfo.resources`
(`MachineResources`) says the rest: cores, memory, a concurrency limit from the two, the
machine's tmpdir, and the tools the daemon can run.

**The daemon reads it, never `ssh`.** The daemon is started from a login shell — often
through `nvm` — and a non-interactive `ssh` session is not, so the two resolve different
`PATH`s. An agent inherits the daemon's. On 2026-09-16 an `ssh` probe reported that a machine
had no `pnpm`; it had `pnpm`, and the operator nearly installed a second one.
`packages/daemon/src/resources.ts` therefore probes `process.env.PATH`, after the listener
binds, and pushes the answer as `machine.updated`. It reports a second copy of a name when
there is one — which is how the machine with the old `/usr/bin/node` answers for itself.

### The rule

> Each task goes to the fastest machine that meets its requirements and still has room; when
> every machine is full, to the one carrying least for its size.

A task may carry requirements — `os=darwin`, `arch=arm64`, `needs=tmux`, `machine=pi` — and
placement obeys every one. The rule is shown in the run panel while the run is still being
planned, and `m` moves a member to another machine until it has a thread. Placement that
cannot be overridden will be wrong on the first run that matters.

### One set of resources per member

Each member gets a port, a `COVEY_HOME` and a `COVEY_CONFIG` that nobody else in the run has,
and the brief template substitutes them. This is the defect that made the issue: the brief of
2026-09-16 gave all fifteen agents the same throwaway port, and one of them ran
`covey stop --port 3799` and stopped a daemon another agent had started.

Ports come from a contiguous block in 3800–3999, chosen from the run's id, so a member can
never be handed 3790. The block depends on the run's id alone and not on how many members it
has, or adding a task would re-number a member already at work on its own port.

### Tracking, and talking to it

A run is a sidebar row that opens to its members: task, thread, machine, branch, pull
request, state. `planned → dispatched → working → review → merged`, plus `blocked` and
`withdrawn`. `blocked` is not an error, and `withdrawn` is an outcome beside `merged`, with
the reasoning kept in `note`.

Everything but the pull request streams over the shell subscription the sidebar already
holds. `run.pullRequest` fetches the rest, with `gh` on the machine that holds the branch —
identity and state only; mergeability is #45's.

`s` in the run panel sends one message to every member, to the marked ones, or to one. The
operator of 2026-09-16 sent the same correction to fifteen threads four separate times, each
one a hand-written loop over thread ids.

## Integrating a run

A run dispatches work and tracks it (#44). This is what happens when the work comes back:
the gate, the conflict queue, the audit, and the one party that merges. The rules come from
a real run of fifteen agents on 2026-09-16, and every one of them cost something.

`packages/daemon/src/integrate/` holds it. Everything in there is pure but `gh.ts`, which is
the only file that starts a process, so a test passes a `fakeHost` and nothing reaches GitHub.

**Green is not the gate.** A check is green against the base it ran on, and the base moves.
Two pull requests of that run were each green and each `MERGEABLE`, shared no line, and broke
`main` when both landed: the second one's checks were computed before the first existed. So
`summariseChecks` treats four states as a refusal — `failing`, `pending`, `stale` and
`absent` — and a green check whose `startedAt` is earlier than the base head's commit date is
stale. GitHub's own `mergeStateStatus` of `BEHIND` says the same thing and counts too.
A merge queue cures this at the source, because it runs the checks on the queued merge
result; the rule stays, because the queue is a repository setting a run cannot assume.

**A test that exists is not the gate either.** When the operator asked every agent to revert
its fix and run its test again, three of five already-merged agents found their tests proved
nothing. So a member carries a `RegressionEvidence` record: what it reverted, which test, and
the failure verbatim. No machine can judge a test, and `evidence.ts` does not pretend to. It
refuses the three cheap fakes — no record, no failure text, and the output of a run that
passed — and shows the rest to a person.

**The conflict queue is serial, largest diff first**, so the cheapest change pays the
re-merge tax. `buildQueue` also writes each member a brief that names what lands before it
and in which file. The brief says in its own words that file overlap is a hint: in the real
run the predicted collision never happened, the real one was in a file nobody listed, and the
hard part was a behaviour question rather than a merge.

**Never merge under a running turn.** A run owns the map from thread to branch, so the gate
refuses while the member's thread runs. The daemon reads that from the thread itself and
never from the caller. After any merge the audit asks
`git rev-list origin/<base>..origin/<branch>` of every merged branch; one line of shell that
would have caught a real loss of 211 lines at once.

**One party merges.** `mergeMember` is the only path to a merge, it takes a `MergeParty` and
refuses anybody without `integrator`, and it reads the gate fresh rather than trusting a
verdict from a minute ago. Members never get push rights to the base branch.

The RPCs are `run.gate`, `run.memberDiff`, `run.queue`, `run.merge` and `run.audit`. Each is
answered by the daemon that holds the member's branch, because that daemon has the checkout,
the `PATH` and the `gh` login.

## The loop: an issue, a pull request, and the answer

A run dispatches work (#44) and a run lands work (#45). Issue #94 is the part between the
two: a thread takes an issue, opens a pull request, and hears what GitHub says about it. An
agent ran that loop by hand on 2026-09-21 and got it wrong three ways, which is what the
rules below come from.

**The record is on the thread.** `Thread.issue`, `Thread.pullRequest` and `Thread.watch` sit
on the thread row, so a restart reads them back and a move carries them (an export copies the
thread whole). The sidebar puts the issue number before the title.

**Taking an issue** is `thread.takeIssue`, or `issue` on `thread.create`, which is what a run
member gets from its task. The daemon refuses, with `taken`, when another live thread of the
same project on the same machine holds the number. Two machines cannot see each other, so
the claim is per machine; a claim every machine can see is a known gap below.

**Opening a pull request** is `thread.openPullRequest`. The daemon that holds the branch
pushes it, runs `gh pr create`, records the number and starts the watch. When the thread took
an issue and the body does not name it, the daemon adds `Closes #N`. `createPullRequest` is
the second write on `Forge`, beside `mergePullRequest`; a forge has neither unless it was
built with it, and `assertReadOnly` still refuses `pr create` on the read path. A pull request
opened by hand is handed to covey with `thread.watch`.

**A body goes up unwrapped** (#189). GitHub renders one newline inside a paragraph of a pull
request, an issue or a comment as a line break. A model writes its prose wrapped at about
eighty columns, so a body that reads as paragraphs where it was written arrives at the reader
broken after every eightieth character. `integrate/reflow.ts` is pure and joins those lines
back, one line per paragraph, on the way into `thread.openPullRequest` and
`thread.commentPullRequest`. It runs *before* `attachMedia`, never after: the attachment URLs
go in one per line, and a later unwrap would join them into the prose. It joins a run of lines
only when the run carries the signature of a wrap — the widest line is between 60 and 120
columns, and every line but the last is already too long to hold the first word of the line
under it. A fence, an indented block, a table, a heading, a list marker, a blockquote marker,
a rule and markdown's own hard break each end a run. A column of short lines fails the width
test, and a column of paths or URLs fails the word test, because a line of one long word is
never a wrapped sentence. One case stays ambiguous and the module joins it: several long lines
of several words each, meant as a column, with no list marker and no fence. Nothing in the
text tells that apart from wrapped prose, and the answer is a list or a fenced block. An issue
the agent opens with `gh issue create` gets none of this, so the `/covey` skill asks for one
line per paragraph as well.

**Media on the pull request** is `attachments` on `thread.openPullRequest` and on
`thread.commentPullRequest` (#105), which `covey pr open --attach F` and `covey pr comment
--attach F` ask for. GitHub renders a video or an image inline only when the file is a *user
attachment*, the kind the web form makes; a release asset, a raw file in the repository or an
outside host stays a link, and the markdown sanitizer strips a `<video>` with an outside
source. The REST and GraphQL APIs have no endpoint for one, but the route the web form uses
takes the `gh` token: `POST uploads.github.com/user-attachments/assets` with the name, the
media type and the repository id in the query, and the bytes as the body, answers 201 and a
`github.com/user-attachments/assets/<uuid>` URL. `uploadAttachment` on `Forge` is that
call, the third write, and `commentPullRequest` the fourth; each exists only on a host built
with `allowAttach` or `allowComment`. `integrate/attach.ts` is pure and holds the rules: the
media type comes from the extension and only what GitHub renders is allowed; an image may be
10 MB and a video 10 MB on the free plan or 100 MB on a paid one, with the free cap when the
token cannot read the plan; every check runs before the first upload, and every upload runs
before the push, so a refusal leaves no branch on the remote and no pull request with a path
in its body. Anything but 201 is shown whole, with the by-hand fallback, because the route is
undocumented and the answer is the only clue. A video goes into the body as a bare URL on its
own line and an image as an image, at the end in the order the flags were given, or where a
`{{attach:NAME}}` stands. Each file is copied into `<data dir>/attachments/<thread id>` first
— the daemon's own dir, not the thread's file store, because the copy has to outlive the
worktree — and a note names the file, its URL and the copy, so a person can re-upload by hand
when the URL dies.

**The daemon that holds the branch watches.** A poll runs on a timer, thirty seconds after
the last one and half as long again after every quiet poll, up to five minutes. It reads the
pull request and its line comments through `Forge`, so a test hands in `fakeHost` and
reaches nothing. `integrate/news.ts` is pure: it takes the facts and the cursor of what the
thread has heard, and answers with the events the thread has not seen. Three rules live
there, and each has a test:

- **Every terminal state is news.** A failed check fires exactly as a passed one does. The
  hand loop left when the merge state stopped being `BLOCKED`, and a failure never fired for
  95 minutes.
- **The checks are read from the check runs, never from the merge state.** GitHub answers
  `BLOCKED` both while the checks run and after they fail. A head with no check at all is an
  answer too, after two minutes of grace.
- **An answer is delivered once.** A checks verdict is keyed by the head it was for, a
  conflict by its head, and every review and comment by its id. The cursor is in the row, so a
  retry, a reconnect or a restart sends nothing twice.

**An event reaches the thread as a turn.** This is the primitive the rest exists for. A note
in a transcript is read by a person; a `turn.send` resumes a session the engine released,
and the agent reads the failure, fixes it, and pushes. The turn names the checks that failed
with their URLs, the review with its words, the comment with its file and line, and which
round this is.

**The loop is bounded, and the bound is on the work.** An event that asks for work — a
failing check, a conflict, a review that asks for changes — costs a round; a pass, a comment
or an approval costs none, and neither does a base branch that moved. `behind`, and the
stale pass it is a sibling of under `auto`, are the base's news and not the change's:
nothing the thread pushes stops the base moving again, and on a repository several covey
threads land on they fire every few minutes. #199 is what charging for them cost — every
open pull request of 2026-10-02 spent two of its three rounds merging `main`, and the first
real failure met a budget that was already gone.

A watch sends at most `maxRounds` (default three) turns that ask for work. The next one does
not end the watch. `splitForBudget` holds the work-asking events back, they go in the
transcript as a note a person reads, covey says once that it has stopped waking the thread,
and `PullRequestWatch.spentAt` records when. The poll goes on, so a review that signs off, a
checks verdict with nothing left to fix and the merge itself still arrive as turns, and an
`auto` watch still merges. Ending the watch instead is the whole of #199: the rounds ran out
on a base that moved, the watch stopped, and the pull request then sat approved with six
green checks and nobody left to merge it. A `reviewer` watch is the one exception and still
ends in `blocked` — a review that may not read another push can never sign off, and the
author would wait for a verdict that is not coming. A batch that ends the watch skips the
budget under either role: the pull request is over, so there is no work to hold back.

A watch that runs 72 hours without a merge or a close ends in `blocked`. That is now the
only bound on a base that churns for ever; the round budget no longer catches that case, and
it caught it badly, by killing the pull request with it. A separate and much larger count of
base-moved turns is what would catch a livelock without bringing that back.

The TUI reads a run member's thread and moves the member to `blocked` when the watch ended
that way **or** when its budget is spent, with the watch's own words, which is the run's own
way of saying "a person has to look". Reading `watch.state` alone would bury the one member
covey has stopped asking — #199's own shape a level up.

**An agent asks from its shell.** `covey issue take <n>`, `covey pr open`, `covey pr comment`,
`covey pr review`, `covey pr watch`, `covey pr policy`, `covey pr status` and, from a review
thread, `covey review approve|changes|status` (`packages/cli/src/loop.ts`) speak to the local
daemon over loopback for the thread in `COVEY_THREAD_ID`, with Node's own `WebSocket`, so
they need nothing installed in the agent's shell. The `/covey` skill
(`plugin/skills/covey/SKILL.md`) tells the agent the loop: take the issue, work, prove it,
open through covey, stop the turn, and act on each `covey watch:` message; `--auto` only when
the user said to merge on their behalf.

**Work the user only described takes the same loop without the issue (#191).** The skill began
at an issue number, so a bug a person described in conversation fell outside it, and the first
answer to that was to have the agent file the issue itself. That was the wrong default: most of
what a user asks for in conversation is not issue-shaped — a fix they watched happen, a rename,
a change named in one sentence — and an issue filed for each one is opened and closed inside the
minute by the same agent, with no reader in between. So the skill holds two loops that differ in
one step, and one rule that picks between them: a number the user named, or an issue the user
asked for, is the issue loop; anything else is the no-issue loop and files nothing. The pull
request is the record either way, which is why the body of one opened with no issue says what
the user asked for as well as what changed. Everything after `covey pr open` is the same text
for both. The daemon needs none of it: `Closes #N` is added only `if (t.issue && …)`, so a
thread that holds no issue already opens a pull request with no `Closes` line, and
`watch.test.ts` holds that. What the daemon does carry is the reach of the skill — the
frontmatter `description` is the whole of what a plugin puts in a session's context, so it names
the second loop as well, or the model never loads the skill for the work that has no number
(`plugin.test.ts`).

The skill reaches a session as a **plugin**, not as a personal skill. The daemon hands
`plugin/` from its own checkout to every session it starts (`plugin.ts`, the SDK's `plugins`
option, one `--plugin-dir` on the process), so a pull updates it and the internal update
installs it on every machine. The first version linked the skill into `~/.claude/skills`,
and it answered `Unknown command` after every restart: the SDK resumes a session from
covey's store by building a temporary config directory (`claude-resume-<id>`) and pointing
`CLAUDE_CONFIG_DIR` at it, and that directory carries the transcript, the credentials,
`.claude.json` and `settings.json` — nothing from `~/.claude/skills`. A thread's first
session read the link; none after it did. A brief is then one line:
`/covey take issue 94 to completion, automerge when done`.

**And the thread prefers the loop without being asked.** A plugin *offers* a skill: its
name and its one-line description go into the session's context, and the model then
decides, turn by turn, whether to read it. The description asks for the words of an issue,
so a thread that opened with "fix this bug" never reached for it — it committed, ran
`git push`, opened with `gh pr create`, and the daemon watched nothing, because no pull
request had come through `covey pr open`. A reader had to type `/covey` to get the loop.
`COVEY_PREAMBLE` (`plugin.ts`) closes that: the engine appends it to Claude Code's own
system prompt (`systemPrompt.append`) for every session that gets the plugin. It names the
thread, names the skill and the `covey` command, says which first acts call for the skill,
and holds the two rules a person cannot take back — never push to the base branch, never
merge. The note goes with the plugin or not at all: a daemon that runs from no checkout has
no `plugin/`, and a note naming a skill the session cannot load is worse than no note. It
stays a pointer rather than a copy, because every word of it rides on every turn of every
thread while the skill costs nothing until the model loads it. The SDK records the rendered
prompt at a conversation's first request and replays the record on each later request and
resume, so an edit to the note reaches a running thread only at its next compaction, and a
new thread at once — which is the behaviour to want, since a prompt that changed
mid-conversation would invalidate the cached prefix and discard the model's earlier
reasoning. `preamble.test.ts` holds the three halves: the SDK option, the pairing with the
plugin, and what the text says.

**Acting from a client (#108).** A person at the web client reads an item with
`github.item` and acts with `github.act`: a review (`approve`, `request_changes`,
`comment`), a comment, a merge with a method, a close or a reopen. The daemon of the
project's machine runs each in the project's checkout on a host built for that one write:
`allowReview` for `reviewPullRequest`, `allowComment` for `commentIssue` beside
`commentPullRequest`, `allowClose` for `closeItem` and `reopenItem`, `allowMerge` for the
merge; the read path still refuses `pr review`, `pr close`, `pr reopen`, `issue close` and
`issue reopen`. The engine checks before `gh` starts: a review on an issue, a merge of an
issue, a review that asks for changes with no body. The thread that holds the number gets
a note that names the act and the client, and the watch delivers the review, the comment
or the merge as a turn on its next poll, the same as one made on GitHub. A merge from the
client is the person's decision, so it is not held under a running turn; the client warns
when the thread is still working, because the daemon's own `auto` merge would wait.

### The automated review

A change nobody reads was the hole in the loop. A reader who wanted one had to open a
thread by hand, ask it to review, ask it to comment, and then tell the first thread what
the second had said. So covey starts the reviewer itself: **opening a pull request starts a
review thread**, and until that thread signs off covey does not call the pull request ready
and an `auto` watch does not merge it.

**A reviewer is a thread, not a mode.** It is an ordinary covey thread — a worktree, a
session, a row in the sidebar — created by the daemon with `origin.by = "agent"` and
`origin.parentThreadId` set to the thread that wrote the change, so the sidebar paints it
under its author where a reader looks for it. Nothing new had to be built for the nesting,
the watch, the archive or the transcript: a reviewer gets all of it by being a thread. The
link back is `Thread.reviewOf`, on the reviewer's row, and the author's own record is
`PullRequestWatch.review`, so a restart reads both back.

**The reviewer's worktree is the branch under review.** `newWorktree` takes a ref for this:
it fetches the pull request's branch and makes a worktree at `origin/<branch>`, under a
branch name of its own, because git refuses to check out a branch a second worktree already
holds and the author's worktree holds that one. `trackBranch` then sets the upstream to the
branch under review, which does two things: `git pull` works, which is what the reviewer is
told to run when the author pushes, and `git push` is refused by git itself under
`push.default=simple`, which enforces "never push to this branch" without covey having to.

**The words go on the pull request; the verdict goes in the database.** A review thread runs
under the same `gh` login as the author, and GitHub refuses an approval on your own pull
request — so the sign-off cannot be a GitHub review. It is covey's own record,
`ReviewRequirement`, read by `mergeReadiness`. The comment is still the artefact a person
reads beside the change, so the verdict is written into it as well, in a tagline that
`integrate/review.ts` adds and reads back: **from an automated covey review**, with
`Approved` or `Changes requested` in front of it. Covey writes that tagline and the reviewer
cannot, because a reviewer asked to write its own marker would one day write a different
one, and the marker is what tells a reader a machine wrote the words. The marker is anchored
to the start of a line, so a comment that *quotes* a review — which every answer to one
does, since `describeEvent` quotes with `> ` — is not read as a review itself.

**The author owns the build; the reviewer owns the code.** `PullRequestWatch.role` says which
side a watch is, and the two hear different things. An author hears every checks verdict,
every conflict and the merge. A reviewer hears a *push* — a new head is its signal to read
the diff again — and hears no checks verdict and no conflict at all: a red build is work the
author already has in hand, and a round of a reviewer's budget spent on it is a round it
cannot spend on the code. Both hear every comment and the merge, because a reviewer with
nothing left to review has to stop.

**No thread hears a comment it wrote itself, and the proof is on the comment.** Every thread
of one pull request writes from one GitHub account, so no author login can tell a reviewer's
comment from the author's. Without this the reviewer's own review came back to it on the next
poll as a turn asking it to answer itself, and a comment costs no round, so nothing bounded
it. So covey signs every comment it posts with the id of the thread that wrote it
(`integrate/sign.ts`), and the watch drops a comment carrying its own signature. The marker
is an HTML comment, which GitHub renders as nothing; covey's own markdown escapes it, so
`itemBase` strips it from what a client shows and `quote` strips it from what an agent is
told. Covey writes it and the agent never does, for the reason the review tagline is covey's:
a marker an agent had to remember is a marker that one day reads differently.

`WatchCursor.posted` is the second half and was the first attempt. It holds the URLs the
thread wrote, and a URL is on both sides only when GitHub lists one — it lists plenty of
comments with none, and that is where the reviewer heard itself. It is also a bounded list on
the thread row, so it holds nothing for a comment written before the watch started and
nothing after a watch is stopped and started again. It stays, because a comment covey posted
before it signed them carries no signature; it is never the only guard.

**The review is a `mergeBlock`, and needs no event of its own.** A green check is not a
merge, and the watch already carries what stands between the two — a draft, a conflict, a
base that has moved, a branch rule. The automated review is one more of those, under the code
`unreviewed`, and it is the only one that is covey's own refusal rather than GitHub's; that is
what `blockLead` is for, because "GitHub will not merge this" would send the agent looking for
a branch rule that is not there. Everything else follows from the mechanism that was already
built: the checks verdict is keyed on the block, so the pass is re-delivered the moment the
review signs off, in the same turn as the sign-off comment — the reviewer's words and what
they add up to, together, and the "ready for a person" sentence comes from the same place it
always did. Asking for another reviewer blocks the pass again, and the next sign-off clears
it again, with no state to keep. The block waits for a machine rather than for a person, so it
costs no round: there is nothing the author can push that makes a reviewer finish sooner.
`mergeReadiness` reads the review **last** for the same reason `mergeBlock` does — a reader
told "the review has not signed off" about a branch with a red check has been told the wrong
thing.

**A reviewer is not on the screen.** A reader did not ask for it, and a sidebar that grew a
second row per pull request would make covey's own machinery look like their work.
`Thread.hidden` says so and `threadIsHidden` is the one place that reads it, because hiding
has an escape hatch a plain `if (t.hidden)` would miss: **a hidden thread that needs a person
is never hidden.** That is the fold rule of #69 one step further out — a reviewer in a strict
permission mode asks for an approval, nobody else is watching it, and off the screen the whole
pull request waits for ever on a prompt the reader cannot see. The switch is the reader's own
(`prefs.showHidden` and the settings overlay in the TUI, `localStorage` and the Detail rows in
the web client), a device preference like the theme and the level of detail, carried in no
command. Hiding is applied where the lists are built — `liveThreads` in the TUI, `projectRows`
in the shared client — so the counts and the tallies hide exactly what the rows hide; a number
the reader cannot reconcile with what is above it is worse than no number.

**So the thread being reviewed says so.** Its reviewers are invisible, and a thread with a
pull request open sits still for minutes: without a mark it reads as stalled, which is the one
thing hiding must not cause. `threadReviewing` counts the reviewers still working — one that
asked for changes counts too, because it waits on the author and the loop is as live as when
it was reading — and the TUI paints `⊙` in the status cell of the row, where the `●` of a
thread at work and the `✓` of one that finished go. A glyph and not a colour, for the reason
the agent mark is one: covey runs over ssh, in tmux, and on terminals with a narrow palette.
The web client says it in words instead, through `threadStatusLabel`, which answered `idle`
for the whole review before this; it comes after every state that needs the reader, because
being reviewed is not something to act on.

**And a thread under review is not finished.** The `✓` in the sidebar and the green dot on
the phone both say one thing: this thread is yours again, so settle it, ask more of it, or
leave it. A turn that ended is not that. Covey's own reviewers read the change after the
author stops and the next turn comes from them, so a thread that painted both marks at once
sent the reader to a thread with nothing in it to do. `threadIsFinished` is the one rule —
the turn completed *and* no reviewer is still reading — and the three places that said a
thread was done now ask it: the glyph (where the review comes first, because the cell paints
one), the tone of the dot on the phone, and the bell. The bell is the same claim in another
channel, so a turn that ends into a review rings nothing and says `under review` instead; the
record is kept, and the turn that ends the review lands the `✓` it was holding. What the
reader has to act on is nearer than any of this and is asked first: a failure and an approval
come through whatever covey is doing with the change.

**A reviewer outlives nothing.** Archiving or deleting the thread that wrote the change
archives its reviewers: a session is 250 MB and a worktree is a checkout, and the change
they were reading is nobody's work any more. The record is marked `dropped` first, so the
reviewer's own archive raises no "the review did not finish" turn on a thread the reader
has just put away.

**A review that ends with no verdict is reported.** A dropped reviewer can never sign off, so
the merge would wait for ever in silence. Archiving the thread, deleting it, or its own watch
running out of rounds marks the record `dropped` and sends the author a turn saying so and
what it means; that turn comes from the daemon and not from a poll, because there is no
artefact on GitHub to read it from. A reviewer that already decided is left alone — covey
archives a reviewer itself the moment it signs off, and that is not a drop. A pull request
that merges or closes under a reviewer ends its seat quietly, because the author is reading
the same merge on its own watch.

**How many.** One, unless the caller says. `covey pr open --no-review` asks for none and
`--reviews N` for N, up to five, because each reviewer is a session under the machine's own
`maxLiveSessions` ceiling. `covey pr review [N]` adds reviewers to a pull request that is
already open, which is the answer when one was dropped. A reviewer that fails to start is a
note on the author's thread and never a throw: the pull request is already open on GitHub,
and the requirement counts the reviewers that really started, so the gate can never wait for
a thread that does not exist. `covey review approve` and `covey review changes --body "…"`
are the reviewer's two commands, and a `covey pr comment` from a review thread is tagged
too, whichever command asked for it.

**Every watch has an end.** A merge or a close ends it. Archiving, deleting or moving the
thread drops it, as does `thread.watch` with `null`. The two hand-rolled loops still asking
GitHub every fifteen seconds an hour after their timeout are the reason.

**A merge puts the thread away.** The loop ends at the merge, so the only answer a turn
could bring back is "it merged" — a session resumed, a model call spent, and a row the
reader then archives by hand. The poll that sees the merge therefore writes the news as a
note and archives the thread. The note is `describeArchive`, and it carries the rest of the
batch as well as the merge, because the poll that merges often reports the sign-off or the
checks in the same breath and a reader must not lose a reviewer's words to the archive.
The setting is `MachineSettings.archiveOnMerge`, a row on the machine's control panel and
on the web client's machine sheet. It is on unless the machine says otherwise, so `null`
reads as on and `daemon.json` holds only the refusal; off, the merge arrives as a turn and
the thread stays where it was. Archiving drops the session and takes the worktree
back, so it waits for a session that still owes somebody something: a turn running, an
approval nobody has answered, or a background task, which leaves no running turn behind
(#156) and dies with its process. `ClaudeSession.owes` is the half of `busy` that outlives
a turn, and it is what `finishTurn` asks, because the CLI clears its own bookkeeping after
the result handler has run. A task that never reports leaves the thread on the screen,
which is the safe way for this to fail. A message nobody has answered stops the archive
outright rather than delaying it — whoever wrote it has said the loop is not over.

**Who accepts the work.** The watch carries a merge policy, `PullRequestWatch.merge`, set at
`thread.openPullRequest` or `thread.watch` and changed with `thread.setMerge` (`M` on the
thread row, or the palette). The default is `manual`: green is not the gate (#45), so a
passing check ends nothing, and the watch goes on until a person or the run's merge party
merges the pull request. That is the flow for "post screenshots, and I will look". `auto` is
for "fix this, then merge when you're done": the daemon merges on the first poll that finds
the pull request ready. Ready is `mergeReadiness` in `news.ts`, and every refusal is a fact
GitHub reported: open, not a draft, `MERGEABLE`, no review that asks for changes, no review
the repository still requires, and the checks green against the current base head by the
same `summariseChecks` the gate reads. Under `auto` a green check against an older base is a
`stale` event, which asks the agent to merge the base in and push, and costs a round. The
merge never runs under a running turn: the poll reads the thread row and waits for the next
poll. GitHub refusing the merge is reported to the thread once per head and the watch goes
on; a person decides, or a push starts the loop again.

## Browsing the sidebar

The tree is **projects first**. A project is a repository on one base branch, and one row
stands for it however many machines hold a clone. The client groups every machine's projects
by their normalised remote *and* their base branch (`projectPool` in `@covey/client`, which
`projectGroups` in `store.ts` keys on). One repository on `main` and the same repository on a
feature branch are therefore two rows: the work differs, and so does the commit each thread
starts from. The threads of every machine in the pool sit under the one row, by recency. Each thread row names its machine when the pool has more than one.
A project with no remote is a group of its own, keyed by machine and id, so two machines'
directories of the same name never merge. The fold key of a project is its group key. A fold
made under the old key, `<machine>:<project id>`, moves to the group key when the machine's
snapshot arrives, so a fold from before pooled rows still holds. The machines sit in a
section of their own below the projects. The machine row still opens the control panel, and an offline one still says
what to press.

**The window over the tree is the reader's own.** `sidebarCells` gives every row one line and
puts a blank above each heading; `sidebarTop` says which line the pane starts at, and
`app/model.ts` hands the slice to the painter and to the mouse hit test together, for the reason
the transcript's lines are built in one place. The cursor pulls that window only as far as it
must to be seen, and only when the cursor itself moves — the effect that asks for the pull is
keyed on the cursor's *key*, not on its index, because the index changes whenever a turn
re-sorts the tree and a window that followed it would drag the screen away from a reader who
had scrolled elsewhere. A wheel notch over the sidebar moves the window and leaves the cursor
where it is, so a scroll never changes which conversation is open; a sidebar short enough to
fit the screen hands the notch to the conversation, as every other notch in the terminal is.

Both of those are #204, and both were one line before it: the list used to be *centred* on
the cursor, which made the cursor the only window there was. So a click re-laid the tree under
the hand that made it, and the wheel could not touch the sidebar at all — moving the cursor
opens the thread it lands on, and a scroll must never do that.

A new thread goes to a machine of the pool. One connected machine needs no question. More
than one asks, and the pick lists the machines the way `rankMachines` orders them for a run:
the fastest with room first. The project's name starts as the repository's, and `r` on the
row renames it on every machine of the pool, because each daemon holds its own row.

A new project starts from a pick of the repositories the user can reach. The pick opens at
once, with two fixed rows, and the list joins it when a machine answers. The client asks the
connected machines whose daemon found `gh`, in turn, because the token lives on the machine
and a `gh` on the path is not always logged in. `repos.list` is one REST call, paged, for the
user's own repositories and every organisation's, newest push first. The reader filters the
list by what they type. The two fixed rows make a new repository through `repos.create`,
private or public, or take a URL for one `gh` cannot list. With no `gh` to ask, the URL is
the whole of it. The list goes through the daemon's read-only `gh` path. `repos.create` is
the one write beside a run's merge, and it sits alone in `repos.ts`. This version has no
local repository, where one machine holds the bare repository for the others: the others
would have to pull from it, and daemons do not talk to each other.

After the repository, the branch it works from: `repos.branches` reads the remote with
`git ls-remote` on a machine, and the pick lists the default branch first, as the row that
leaves the base unset, then the others (see *A project on a branch of its own*). A remote
that cannot be read goes straight on with the default branch. A repository just made has one
branch, so that pick is skipped. Then the machines. The pick offers every saved machine,
connected or not, with the connected ones marked. A machine that is not connected clones when
it next answers. The request waits in `TuiConfig.prefs.pendingProjects`, and the store sends
it on the next connection. The entry leaves the list once the machine has the project, and
not before, so a client that stops mid-clone still owes it on the next start. This lets an
offline machine join a pool now, and it needs no channel between daemons. The palette adds a
machine to a pool later. `D` on the project takes a machine out of one: the rows and the
threads go from that machine, and the clone stays on disk.

Moving the sidebar cursor shows what it is pointing at, so the tree can be read
without committing to anything:

- a **thread** row opens its transcript, debounced by 120 ms so holding ↓ costs
  one `thread.snapshot` rather than one per row. Focus stays in the sidebar;
  enter is what moves you into the composer.
- a **project** row draws a summary in place of the transcript: the repository,
  one line per machine in the pool with what runs there, the thread counts, and
  one line per thread with its status, its latest turn's diff and when it last
  spoke.
- a **machine** row draws the machine: os/arch, daemon and Claude versions,
  tailnet name, the defaults new threads inherit there, the last update, and a
  line per project. The **machines** header draws them all. A **fleet** row opens a
  panel that adds a machine or a project to that fleet, and renames it.

The cursor is a row *key*, not an index into the row list. The tree re-sorts
under it — `byRecency` moves a thread to the top of its project on every turn
that starts and every turn that finishes, on any machine — so an index points
at a different thread a moment later, and the preview opens a conversation
nobody asked for. `cursorIndex` in `sidebar.ts` turns the key back into an
index, because the painter and the hit test below still speak in rows. When the
row a key names goes — archived, deleted, moved, folded away with its project —
the cursor falls back to the index that row was on, and App writes the key of
whatever is there back, so the next re-sort has a live key to hold.

A preview fetches a screen's worth of the thread, not the thread. The page is
`previewPage(height)` items for a transcript pane `height` lines tall: an item
is at least one line, so that always covers the pane, and in practice covers it
several times over. The saving is not mainly the bytes — it is that
`layoutTranscript` renders *every loaded item* to lines on every frame, whether
or not it is on screen, so a 300-item page makes each preview several times more
expensive to paint and to keep painting. Scrolling back, or opening the thread
for real, pulls the rest in through `loadOlder()`. In the one case the sizing
cannot cover — a pane taller than the 300-item cap, filled with one-line items
— App notices the layout came up short of the pane and asks for another page.

For the same reason `watchThread` puts only the snapshot on the critical path:
dropping the old subscription and opening the new one happen behind the first
paint, since the new subscription carries `afterSeq = snap.seq` and replays
anything it missed. Browsing used to pay three round trips per row for one
paint's worth of data.

Clicking a row does exactly what enter does on it — open the thread, open the
chat of the project or the fleet, open the machine's control panel — because the mouse should not have a
vocabulary of its own. That requires the click to land on the row that is
actually painted there, which is not `screenRow - 1`: every top-level row after
the first is preceded by a blank line, and a tree taller than the pane is a
window over the rows. So `sidebar.ts` turns the rows into the list of lines as painted, and App
hands that one array to both `Sidebar` and the hit test — the same trick the
transcript uses for drag-selection. The wheel over the sidebar moves the cursor
instead of scrolling a viewport of its own, so one thing decides both what is
visible and what is shown.

## The chats: covey, a fleet, a project

A chat is a thread of a local project the daemon makes, and no client paints that project
as a row. There are three levels, and a level is only a scope: the same session, the same
`covey admin`, the same prompts. The covey title row opens the covey chat, a fleet row the
fleet's, and a project row the project's.

**The identity is the hidden project's `localId`.** It is `.covey`, `.covey-fleet` or
`.covey-project-<id>`, and `localProjectId` strips a leading dot, so no name a reader types
makes one. A project chat also has `Project.chatOf`, the project it is about on the same
machine. `chatLevel` is the one test of the level, and `isChatProject` is true for all three.

**The key carries the scope.** The daemon gives each chat's session its own
`COVEY_ADMIN_KEY`, an HMAC of the daemon's secret over the id of the hidden project. The
connection's thread id decides nothing. `Engine.adminCommand` refuses a command outside a
project chat's project with `forbidden`, before the reader is asked. The token, the
extensions and the machine settings answer a covey chat and a fleet chat alone. A daemon
knows its own machine only, so the line between a fleet chat and the covey chat is the
CLI's: `admin.check` answers the level, and `adminReach.ts` decides which machines `--on`
may name.

**The covey chat reaches every fleet.** `remoteParent.everyFleet` marks a thread it makes
in another fleet, so the relay of that thread's question may cross the line back. No
other relay may.

**A click opens and never folds.** A row that opened a chat *and* folded would hide the
work each time the reader spoke about it. So `←` and `→` fold, as they do for a group of
threads, and the command palette has a row for it. The page and the phone have no arrow
keys, so there the caret folds and the name opens the chat. The control panel of a fleet
is in the palette with the cursor on the fleet.

## A supervisor hears from the threads it spawned

A thread that spawns another one is its supervisor. Its questions reached the supervisor
(#54) and nothing else did: the supervisor ended its turn, no message came, and it never
learned that the work was done, had failed or stood still. So covey sends it a turn that
starts `covey check-in:`. `checkIn.ts` holds the rules and the words, and `checkInRun.ts`
does the work on the watch tick.

**News goes at once and progress goes at an interval.** A member that finishes, fails or
merges is news. A member that works reports at `ThreadCheckIn.every`, 15 minutes unless
the supervisor or the reader changes it. The supervisor knows how long the work takes, so it
chooses: from one minute to a day, or `done` for work of days, which tells it the end and no
progress. `thread.create` carries the choice (`--check-in`), so a long task never sends the
first turns that nobody wanted. A member that pauses (a timer, a usage limit, a
review of its pull request) reports the pause once, at the interval. A member that does
nothing new sends nothing, so an idle fleet costs no tokens.

**The record is on the member's row**, in the daemon that holds it: the time and the
`memberKey` the supervisor last heard. A restart loses nothing. A thread from before this
existed gets a record of what it is now and no turn, or an update would send every
supervisor a turn about threads that ended last month.

**One turn for all of them.** The members of one supervisor on one machine share a turn,
and one that is halfway to its interval rides along, so their clocks fall together.

**A check-in waits for a supervisor that can read it**: not one that works, waits on its
usage limit, or is held by a rule's command. Progress also waits while the supervisor's last
reply ends with a question for the reader. A person reads the last sentence, and a turn
about nothing must not push the question away. News does not wait for that.

**The reader hears of news and not of progress.** `LatestTurn.by` is `checkIn` on a turn
that brought progress only, and `threadNews` says nothing at its end. The daemon drops the
mark when the reply ends with a question, or when a message folds into the turn, because the
turn then answers that message too. The mark also stops a tree of supervisors: the
end of such a turn is no news to the supervisor above. `by: "reader"` marks a turn the
reader started in a member, whose end waits for the interval, because the reader has it.

**A supervisor on another machine** gets the reports through `checkIn.relay`, on the dial of
`ask.relay` and with its checks. The reports are fields, and the daemon there writes the
turn. A machine that is away is tried again every two minutes.

The turn is the rule `checkin.turn` on the event `members.checkIn`, so an extension can
switch it off, and `covey events` shows each one. Change `packages/cli/src/checkIn.ts`, the
preambles and the `/covey` skill together.

## Who started a thread, and where it sits

A thread a program started used to look exactly like a thread the user opened by
hand. On 2026-09-16 an operator ran fifteen agents over two machines, and all
fifteen threads appeared beside the user's own, with nothing to tell them apart
but their titles.

`Thread.origin` records the difference: whether a person or a program asked for
the thread, the `client` name the creating connection gave at `hello`, and the
thread that started it. It is optional, the rule `titleAuto` follows, so every
thread that predates it keeps working and paints as it did.

The name comes from the connection, not from one call. `hello` has always
carried it and the daemon used to discard it; the server now holds it for the
life of the connection and `Engine.dispatch` takes it. `USER_CLIENT`
(`covey-tui`) is the one client a person types into, so every other name is a
program, and a connection that names nothing gets no origin at all.

**It is a hint, not a boundary.** `client` is self-declared and the daemon cannot
check it. Nothing that must not be spoofable may rest on it.

`thread.create` can carry an explicit `origin`, because the client name cannot
answer every case: the TUI dispatches a run's members over the same connection a
person types into, so it says `{ by: "agent" }` outright and the command wins.

### In the sidebar

A child sits under its parent, indented, and a group is **open until the reader
furls it** — then fifteen dispatched threads become one row, with a count on the
parent saying what it is holding. `◇` marks a thread a program started: a glyph, not colour alone,
because covey runs over ssh and in tmux, and colour alone also fails a reader
who cannot tell the pair apart.

**One gutter cell, two columns, every thread row.** It holds the caret when the
row heads a group and the `◇` when it does not. The mark used to sit between the
status dot and the title, which pushed an agent's title two columns right: the
indent is the sidebar's one way of saying *under*, so a thread that was nobody's
child read as somebody's child. A row that is both a group and an agent spends
the cell on the caret — what it is holding is the more useful of the two, and
its children carry the mark.

**The arrow keys furl; the click never does.** `→` unfurls a furled group as it
unfurls a project, `←` furls it, and `enter` and a click both open the thread —
the mouse keeps no vocabulary of its own. Were a click to furl, the row that
most wants clicking, the thread that dispatched everything below it, could not
be opened without collapsing everything under it. `←` on a *child* moves to its
parent, so `←←` is the way out of a group from any row inside it.

The same two keys work a run row, and for a while only one of them did: `←`
furled a run and `→` opened its panel, so a run the operator closed could not be
opened again from the sidebar at all. `→` unfurls first and opens second, on
every kind of group there is. Which default a key reads travels with the key —
every group is open until furled, and an archive is furled until opened — because
reading one without the other answers "is this furled?" wrongly for the archives.

A furled group hides the children that are **working**. It never hides one that
failed, is `waiting`, or has a pending approval: nobody else is watching a
thread that failed, and a run in a strict permission mode would deadlock in
silence behind a hidden approval. Quiet while it works, painted the moment it
needs a person.

A thread's group holds the runs it asked for as well as the threads it started,
and paints them first: a run is the larger piece of work and it names itself.
The count on a furled row covers both.

`threadGroupKey(machine, threadId)` sits beside `archiveKey` and `runKey` in
`AppState.expanded` and persists through `TuiConfig.prefs.expanded`, so a furled
group is still furled after a restart.

A `parentThreadId` naming a thread the sidebar cannot see — archived, deleted,
on another machine — leaves the child a top-level row: a thread is never lost
behind a link that leads nowhere. Two threads naming each other have no parent
outside the pair, so the reachable set is settled from the roots *before*
anything paints; resolving it during the paint would treat "furled" as
"unowned" and resurrect every hidden child.

### A run is not a manager thread

A run is a named group somebody created — the operator in the TUI, or an agent
over the wire — and it finds its members through `run.members`. A manager thread's children find *it*, through a back-pointer on
the child. Same edge, opposite directions, and unifying them would mean
inventing a run nobody named or a parent thread that does not exist. What they
share is the furl mechanism, and that is reused rather than rebuilt: a third
grouping *key*, not a third grouping *model*. A run member's thread is marked
`agent` with no parent, so it is grouped under its run row and nowhere else.

**Nowhere else means nowhere else.** `sidebarRows` claims every thread a run's
members name and takes it out of its project's list, because the member row *is*
that thread — clicking it opens the conversation. Until it did, a dispatched
thread was painted twice: once as a task under the run, once more as a `◇` row
sorted into the project by recency, belonging to no group and so with nothing to
furl it into. The claim is read from the runs this client actually holds, so it
can only hide a thread that something else is really painting; a machine that
has not answered yet claims nothing and its threads stay where they are.

The project row still counts them. Its number means *the work in this project*,
furled work included — a thread group's children are already in it — and so are
the tasks of its runs that are not threads yet (`pendingTasks`). A run spends
most of its life planned rather than dispatched, and a planned task has no
thread, so a project holding one thread and three runs of five used to read
"1" and a furled row hid fifteen pieces of work behind that number. A task that
was dispatched is a thread in the project and is counted as that thread; a task
that merged or was withdrawn is over and is counted nowhere.

The dot beside the number answers for the runs as well (`runIsBusy`,
`runNeedsPerson`). A fold may hide a row; it may never hide that something
inside it is working, or that something inside it is waiting on a person.

A furled run follows the thread group's rule exactly: it hides the members that
are working and lets through the ones that need a person — `blocked`, or a
thread that `needsPerson` answers for. A run in a strict permission mode would
otherwise deadlock in silence behind an approval the operator furled away. It
carries no hidden-count: a run row's meta already says how many members it has,
which is the thing that count exists to tell a thread row.

### Where a run sits

A run used to be painted under the machine, above every project, wherever its
members worked. So a run of five threads in one project stood beside the project
those five threads were in, and the thread that asked for the run had nothing
under it at all: the reader had to know that the two rows were one piece of work.

A run goes where its work goes. `runProject` names the one project every placed
member works in, on the machine that holds the run, and the run becomes a row of
that project. When the run also carries a `parentThreadId` the sidebar can
paint, it goes inside that thread's group instead, above the threads that thread
started — the same place, and the same fold, a child thread gets.

A run this client cannot place stays where every run used to be: under the
machine, above the projects. No members placed yet, members in two projects, a
member dispatched to another machine — a project id means nothing off its own
machine, and one level too high is a run the operator can still find, while a run
filed under a project it does not work in is a lie.

A fold may never hide the fact that something inside it is waiting on a person,
and a run inside the tree gives that rule two more places to fail:

- A furled thread group hides the runs it holds, and never one whose member
  needs a person (`runNeedsPerson`).
- A thread that is quietly working, holding a blocked run, would sit inside its
  *own* parent's fold and take the run with it — not furled, absent, with no
  count on any row to say it is there. `wantsPerson` walks what a thread is
  holding, runs and threads and their runs, so such a thread comes through its
  parent's fold and the path down to the blocked member comes with it. Each
  level filters by the same rule, so letting the thread through lets through
  what raised the need.
- A furled *project* hides its runs the way it hides its threads, which is new:
  a run used to sit outside every project fold. So the project row's attention
  dot reads its runs as well as its threads. A member the operator or the
  tracker called `blocked` has no thread status to read, and without this the
  fold would swallow it in silence.

Three indents say all of this on screen, and they are worked out against each
other rather than written down as constants: `threadIndent`, `runIndent` and
`memberIndent` in `Sidebar.tsx`. A thread row spends two columns on its gutter
and two on its status dot; a run and a project spend two on a caret and a space.
The titles line up because the numbers are derived, not because three literals
happen to agree.

### Telling an agent which thread it is

An agent had no way to know. The daemon sees a websocket, not the process behind
it, so a program that created a thread could not name its parent even when it
wanted to — and that is why some agent threads nested under the thread that
asked for them and some stood alone beside it.

The session now carries `COVEY_THREAD_ID` and `COVEY_PROJECT_ID` in its
environment (`ClaudeSession.start`, through the SDK's `env`, which *replaces*
the environment rather than merging it — hence the spread of `process.env`). A
program that reads them can pass the thread id back at `hello`, and every thread
and every run that connection creates is recorded as a child of it:

```
{"id":"1","method":"hello","params":{"protocolVersion":1,"client":"my-script","threadId":"<COVEY_THREAD_ID>"}}
```

The daemon checks the id against its own database (`Engine.knownThread`) and
drops one that names no thread of its own, or the thread being created. The
same check covers a parent named in the command itself — `thread.create` and
`run.create` both take the id the caller asked for, resolve it, and record only
what resolved — so the stored data can never hold a link to a thread nobody can
paint. Like `client`, the id is self-declared: a hint for a reader, never a
permission. The sidebar's shape and its `←` key read it, and so do the supervisor's
questions and check-ins.

## The machine control panel

Enter on a machine row in the sidebar opens the per-machine panel, so keeping a remote
daemon current does not mean finding an ssh session for it:

- **Update** — the daemon pulls its *own* checkout (found by walking up from its module until
  a `.git` turns up), reinstalls only if `pnpm-lock.yaml` moved, runs `pnpm run build`, and
  restarts. Each step streams its output to every connected client as a `machine.update`
  push; the whole record is re-sent on each change, like timeline items, so a client that
  joins mid-update sees the same thing as one that watched from the start. A failed step
  stops the run — a daemon is never restarted onto a build that did not compile.
- **Restart** — the same restart without the pull.
- **Default model** and **default mode** (manual / auto / bypass) for new threads on that
  machine.
- **Archive when merged** — whether a watch archives its thread when the pull request
  merges, rather than sending the merge as a turn. On unless the machine says otherwise.
- **Live sessions** and **Release when idle** — the two session limits, which is to say how
  much memory that machine spends on Claude sessions. Neither is a default a new thread
  inherits: both apply to the threads running now, and the daemon re-sweeps as soon as one
  changes, so a lower ceiling frees memory on the spot.

  A `null` in either setting means "the daemon's own default", and no client can work out
  what that resolves to — the ceiling's default is read from the machine's memory, so it is 4
  on a Pi and 31 on a 31 GiB workstation. So the daemon says: `MachineInfo.sessionBudget`
  carries the two resolved figures and what one session costs, and it is re-sent with every
  `machine.updated`. The panel therefore reads `from memory (4)` and `default (2 hours)`
  rather than the bare word, and every row of the ceiling's picker is priced
  (`4 sessions · about 1 GB`) — the count of sessions is not what the reader is choosing.
  The rows run to 32, because the default does: a list that stopped at 12 offered a reader on
  a workstation nothing near the number their own machine had picked.
  A daemon built before that field says "default" with no number, rather than a guess made
  from the memory of the machine the *client* runs on.

  The words are `packages/client/src/sessionBudget.ts`: pure, node-tested, and read by the
  TUI's panel and the web client's machine sheet both, so the setting reads the same on a
  phone and in a terminal. Keep the panel's hints short — `Overlay` gives the label whatever
  the hint leaves of the row, so a long hint truncates the label away and the row reads as
  its own footnote. The picker is where the reasoning fits.
- **covey settings** — the last row, and the odd one out: it opens *this client's* own
  panel, which no daemon hears about. That is the whole distinction the row's hint draws,
  and it is there because "settings" is what a reader goes looking for on a control panel.
  `ctrl+k → Settings` opens the same panel.

## This client's settings

Three rows, all written to this machine's `config.json` and read at the next start.

- **Theme** — eight palettes: covey's own, Catppuccin Mocha, Dracula, Everforest Dark,
  Gruvbox Dark, Nord, Solarized Dark, Tokyo Night. Five blocks in front of each name are
  that theme's accent and its four state colours, because the word tells a reader nothing
  about a palette they have not seen.

  `T` in `packages/tui/src/theme.ts` is one object the whole program reads, and `setTheme`
  writes the chosen palette *into* it. Nothing has to be re-imported or rebuilt, and no
  module may read a colour into a constant of its own — that would freeze at the palette
  the process started in. What does have to be told is anything holding painted lines:
  `ItemLines` and the layout memos in `app/model.ts` watch `themeGeneration()`, because an item
  does not change when the colours do.

  covey does not paint the ground; the terminal does. So each theme names the background it
  was measured against and the picker says it, and `theme.test.ts` measures every theme
  against *its own* background rather than against black. A palette that leaves a machine's
  mark under 3:1 on the cursor row, or the selection invisible on a surface it can land on,
  fails a test — which is how Dracula's own current-line and Solarized's base02 both ended
  up one shade darker here than in the theme they come from.
- **Detail** — the same four levels as `ctrl+o`.
- **Bell** — whether a thread that needs approval, finishes or fails rings the terminal.
  Stored as `prefs.quiet`, the name it was written under before it had a row.

A process cannot free its own port and then bind it again, so the restart is delegated: the
daemon spawns a detached `node -e` helper carrying its pid, argv, execArgv, cwd and log path,
then SIGTERMs itself (which closes sessions and the db through the normal shutdown path).
The helper waits for the pid to disappear, then starts the daemon again exactly as it was
launched. Because the daemon is gone before it could report success, the *client* closes the
loop: when a machine it asked to restart reconnects, the update is marked succeeded and the
TUI says so.

## Updating the client itself

The daemon can rebuild itself because the code it is running was read long ago; a TUI cannot
do the same and stay on screen, and it certainly cannot re-exec from inside its own render
loop. So the client asks the layer above it. `ctrl+k → "Update covey"` (or the control panel
of the machine that shares its checkout) sets a `RelaunchRequest`; the app unmounts, `runTui`
returns the request, and `packages/cli` does the work in a plain terminal:

1. the same `Updater` the daemon uses — pull, install if `pnpm-lock.yaml` moved, build —
   pointed at the checkout the *CLI* was launched from (`sourceInfo(here())`);
2. optionally `covey restart` for the local daemon, which is running the same now-stale build
   (offered as a separate answer in the dialog, because it ends any turns in flight — when
   turns are running that option is not the first one);
3. `process.execve` back into the freshly built entry with the original argv. That replaces
   the process image: same pid, same terminal, no supervisor left behind. Where `execve` does
   not exist (older Node, Windows) we spawn a child on the same stdio and wait for it.

The outcome rides along in `COVEY_NOTICE`, which the new process shows as its first notice —
"updated 8689389 → 959cb0b", or the reason it failed. A failed update still relaunches: the
alternative is dropping the user at a shell with no explanation. `covey update` does the same
three steps from a terminal, which is what you want over ssh.

The defaults live in `daemon.json`, not in the TUI's config, so they hold for every client
that connects and survive the restart. `thread.create` resolves a model as command →
project → machine, and a permission mode as command → machine → the user's own
`permissions.defaultMode`. The TUI omits its own last-used mode when a machine default is
set, so the panel is not silently overridden by the client.

### The models a machine offers

The model picker is not a list covey ships. A list covey ships is stale the day a model
ships, and it is stale differently on every machine, because one daemon runs a Claude Code
from last week and another runs today's. So the daemon asks the Claude Code it runs
(`packages/daemon/src/models.ts`): a query whose prompt stream never yields, which starts
the CLI, answers `supportedModels()` from the handshake, and aborts. It runs no turn and
spends no tokens, and it takes about a third of a second.

**Which Claude Code that is.** The `claude` the user installed (#245). Covey sets
`pathToClaudeCodeExecutable` on every query (`sdk.ts`) and installs none of the SDK's
platform binaries, so the version `MachineInfo.claudeCodeVersion` reports is the user's,
and `claude update` reaches covey at the next session. That is the point of reading the
list from it rather than from a constant: the picker offers exactly what a session on that
machine can run. The SDK is still the one exception to the seven-day age rule
(`minimumReleaseAgeExclude` in pnpm-workspace.yaml, and the matching `EXEMPT` in
`scripts/pkg-age.mjs`), because an SDK a week behind the CLI it drives is the likeliest
to meet a message it does not know.

The answer is Claude Code's own list, the account's plan already accounted for. It reaches
clients on `MachineInfo.models`, so both of them have it without asking, and the read
happens behind the listener like the machine's resources do — a client that connects first
shows `KNOWN_MODELS` and a `machine.updated` push corrects it a moment later. `models.list`
answers from the same place, for a caller that holds no `MachineInfo`.

Three rules make it hold up:

- **Store the id Claude Code gives**, which is usually an alias — `sonnet`, `opus[1m]`.
  An alias names the newest model of its family, so a thread pinned to one follows the
  install. A wire id is what froze the old list.
- **Match a stored id on `resolved` as well as on `id`**, because covey stored wire ids
  before this and a thread on `claude-sonnet-5` must still read as "Sonnet". An id no row
  covers is shown as itself: it is what the thread really runs.
- **Read the list again when a session reports a Claude Code that is not the one the
  machine knows** (`onSessionInit`). It is the one signal that costs nothing. This is why
  the version is read again there: `claude update` moves it under a running daemon, and
  the warning for a version outside the range the SDK was tested with moves with it.

`KNOWN_MODELS` in the protocol is the fallback, for a daemon too old to send a list and for
the moment before the first read answers. It is aliases for the same reason.

## Projects: a repository, cloned by covey

A project is a repository. The daemon clones it, and the clone is the daemon's:

```
~/.covey/projects/github.com/<owner>/<repo>/repo.git     the bare clone
~/.covey/projects/github.com/<owner>/<repo>/<prefix>     one worktree per thread
```

`project.create` takes a URL. The daemon normalises it to the identity every machine derives
from a remote, `github.com/org/repo`, and refuses a second create for a repository this
machine already has. The directory is that identity as a path. The host stays in it, because
`github.com/acme/api` and `gitlab.com/acme/api` are two repositories and must not share one
clone. The root is `COVEY_PROJECTS`, else `<COVEY_HOME>/projects` when `COVEY_HOME` is set,
else `~/.covey/projects`. A throwaway daemon on another port therefore clones into its own
directory and never into the real one. `MachineInfo.projectsDir` says which.

The clone is **bare** on purpose. There is no checkout to work from. So there is no "worktree
from HEAD" and no "this checkout" for threads to share. And nothing on the machine is two
days behind `origin` because nobody pulled it.

`git clone --bare` writes no fetch refspec, which would leave `origin/main` unset for ever.
The daemon does `init --bare`, `remote set-url`, a fetch and `remote set-head` instead. The
URL is set on every create, so a retry with another URL for the same repository does not
fetch from the one that failed. The bare repository's own `HEAD` stays unborn. A local copy
of the default branch would never move, and an agent that ran `git merge main` in its
worktree would merge the copy. `origin/main` is the ref every worktree can reach, and the
one a thread is told to merge.

`Project.kind` tells a `clone` from a `checkout` and from a `local` project (see *A project
with no repository* below). A `checkout` is a directory the user pointed covey at,
from before projects were clones. No new project is made that way. The rows that exist keep
working. Their worktrees stay under `<root>/.covey/worktrees`, next to a self-ignoring
`.gitignore`. A `checkout` with nothing to branch from is the one place a thread still works
in the directory itself. A machine may hold a repository twice, as a checkout from before
and as a clone: `project.create` refuses a second clone, not a clone beside a checkout. The
sidebar shows the two as one project, new threads and runs go to the clone, and `D` on the
project names each row by kind, so the reader can remove the checkout once its threads are
done.

`thread.delete` removes the thread's worktree. `project.delete` removes the rows; the clone
stays on disk, because its branches may hold commits nobody pushed. A later create for the
same repository finds the clone and fetches rather than cloning again.

### A project on a branch of its own

A reader who builds one feature branch over many threads does not want each thread to start
from `main` and each pull request to target it. `project.create` takes `baseBranch`, and the
row keeps it as `Project.baseBranch`. Every thread of that project branches from
`origin/<baseBranch>`, and every pull request the thread opens targets `<baseBranch>`, on
GitHub and in `Thread.pullRequest.base`. A run's brief names it too (`{{base}}`). Absent,
nothing changes: the remote's default branch is the base, and the row reads as it did before
the field existed.

The TUI asks for the branch between the repository and the machines: `repos.branches` runs
`git ls-remote --symref <url>` on a machine, with the credentials a clone would use, and the
pick lists the default branch first (the row that leaves the base unset), the other branches
by name, and the `covey/` branches of threads last. `b` on a project row changes the base
later, on every machine of the pool, through `project.update { baseBranch }`; `null` returns
the project to the default branch. A create or an update that names a branch the remote does
not have is refused with code `no_branch`, and a name git would read as an option or a range
(`--x`, `a..b`) is refused before any fetch. The threads that exist keep their worktrees; the
next thread starts from the new base.

A project is one per repository **per base branch** per machine. A second create for a base
another project already works from is refused with code `exists`, and so is a
`project.update` that would move a project onto another one's base: two rows on one base
would fold into one sidebar row, and a new thread could land on either. The bare repository
and the worktree directory are shared by identity, so the two projects share one clone on
disk and `cloneOnce` makes it once. The sidebar, the placement of a new thread and of a run's
members, and the pending clones of a machine that is away are all keyed on the pool, not on
the identity alone. The sidebar row and the web client's row name the base beside the title,
because the two rows carry the same title otherwise.

## A project with no repository

Not all work is a change to land. A reader wants a place to chat, to automate and to keep
files, with the machines, the secrets and the threads a project already gives them. A
**local project** is that: one directory, named by the reader, with no git repository behind
it.

```
~/.covey/projects/local/<name>          the directory, and the only one
```

`project.create` takes `local`, the name the reader typed, instead of `url`. The daemon
slugs it once — `localProjectId` in `@covey/protocol`, lowercased, one path segment — and
keeps the answer as `Project.localId`, with `kind: "local"`. `title` is what the reader
sees and is theirs to rename; `localId` never moves, because it is the identity, and a
rename on one machine would otherwise split the pool. A name covey can make no directory
from is refused with code `bad_name`, quoting the name, and a second project of that name
on one machine is refused with `exists`.

**Every thread of a local project works in that one directory.** There is no worktree and
no branch. That is the whole point: the second thread sees what the first wrote, and the
reader comes back to the files next week. `Engine.newWorktree` tests the *kind* and never
`isGitRepo`, so a reader who runs `git init` in that directory keeps the project they made
rather than silently getting a worktree per thread and a workspace that is empty from
every one of them.

The same local project on two machines is **one row**: `projectPool` keys it on `localId`,
the way it keys a repository on its identity. The two directories hold different files,
exactly as two clones hold different uncommitted work; the row says which machines the
project is on, and a new thread picks one of them. Everything else a project does comes
free — the machines, `project.setSecrets`, the rename, the model, the archive, `covey show`,
the shell, the dropped files, moving a thread between machines.

Four acts need a repository and are refused **by name**: `thread.takeIssue`,
`thread.openPullRequest`, `project.update { baseBranch }` and a **run**. The pull request refusal comes
*before* the branch test, so the reason the reader reads is the real one — a thread of a
local project is on no branch because there is no repository, not the other way round. The
TUI leaves `b` off the project panel's footer for the same reason: a key that can only ever
answer with a refusal is worse than a row without it.

The run is the one whose damage would be done *before* any refusal arrived, so it is refused
twice. `startRun` says it before a placement is even computed — the notice there already read
"a run works in one repository", and this is the test behind that sentence — and
`Engine.assertRunnable` says it again on `run.create`, `run.member.add` and the
`run.member.patch` that moves a member, which are the three ways a member could be put into a
local project. Without it, dispatch makes one thread per task, every one of them lands in the
project's single directory, and several agents edit the same files with no branch, no worktree
and no checkpoint between them.

A session there is told so before its first turn. `COVEY_PREAMBLE` describes the loop, and
every sentence of it is false in a local project, so `preambleFor` sends `COVEY_LOCAL_PREAMBLE`
instead: a directory, no repository, do not look for one, and the two commands that still
work here (`covey show`, `covey env`). The `/covey` skill has *A local project* for the same
reason, and `plugin.test.ts` holds the two against each other.

### Upgrading one into a repository

A local project that turns out to want the loop does not have to be rebuilt. `project.makeGit`
takes a URL and does the rest: `publishDirectory` writes `.covey/.gitignore` first (the
directory holds the file store of every thread that has worked in it, and a screenshot
somebody dropped must not become the first commit), commits what is there — `--allow-empty`,
because a project the reader has only chatted in holds no files and a repository with no
commit has no branch (#176) — pushes it to `main`, and then the ordinary clone runs. The row
becomes a `clone`, and the old directory stays on disk, as `project.delete` leaves a clone.

The repository has to be **empty**. Reconciling the reader's directory with a history somebody
else wrote is not a thing covey may decide for them, so a remote that already has a branch is
refused with `exists` before anything is written. `createRepo` grows one flag for this,
`empty`, which is the one caller that wants no `--add-readme`: the project's own directory is
the first commit, and a README would be a commit the push has to be reconciled with.

The push sets **no upstream**. What is left behind is a checkout of the base branch, and the
one thread that may still be standing in it reads `COVEY_PREAMBLE` from its next turn, because
the project is a repository now — so an upstream would make a bare `git push` there land on
the base branch, which is the first of the two acts that preamble says a person cannot take
back. Without one, git refuses and names what is missing.

Then every thread of the project moves into a worktree of its own, and three rules hold:

- **A busy thread keeps the directory it is in, and so does an archived one.** A running turn,
  an approval that waits, a background task — moving the files under any of them is the one
  thing an upgrade must not do, and that thread is also the agent that ran
  `covey project git`, which is why that command needs no deferral and no refusal. An archived
  thread is the other side of the same coin: a local project's threads are conversations
  rather than changes, so a notes project chatted in for a month has thirty of them, and thirty
  checkouts and thirty branches for work nobody will push is a cost with nothing behind it.
  In both cases the path is written down rather than left `null`, because `null` reads as the
  project's root and that root has just become the bare clone — a thread left `null` would
  land *inside* `repo.git` the next time the reader wrote to it.
- **A thread takes its file store with it.** The pictures a reader was shown live under the
  directory the thread worked in, and `/file` reads them from the thread's cwd.
- **A worktree that cannot be made costs that thread and no other.** The project row is
  already written, so a throw would leave a clone with some of its threads unmoved and nothing
  to say which.

A project on several machines is upgraded one machine at a time, and the client sends the two
halves in order: `push` (the default) to the machine whose directory becomes the repository,
then `push: false` to the rest, which clone what the first pushed and leave their own
directories where they are. A machine asked out of order is refused by name — `no_branch` for
a repository with no commits yet.

Two faces, because the reader may be in either place: `g` on the project row in the TUI, which
asks which machine's files go up when the pool has more than one and then makes the repository
through `gh`; and `covey project git <url>` for an agent the user asked directly, which makes
no repository itself — the agent runs `gh repo create <name> --private` with no
`--add-readme`, which is what the skill says.

## Where a new thread works

Every thread gets its own worktree, `git worktree add --no-track -b covey/<id> … <base>`,
where the base is `origin/<baseBranch>` for a project that names one, else `origin/HEAD`
(else `origin/main`, `origin/master`), and only a local branch in a repo with no remote. Parallel threads in one checkout change the same
files, and a clone has no checkout to offer, so there is no choice to make and nothing to
ask.

covey **fetches `origin` first**. Work is pushed to `origin` and reviewed there, so `origin`
is the truth about what the default branch is; the local branch of that name is one machine's
opinion, and on a machine that dispatches agents it is a stale one, because nobody pulls a
checkout they only ever branch from. Before this (#76) a worktree branched from the local
`main`, which on the macOS host was 46 commits behind `origin/main`, so every agent started
two days back and spent a round merging before its work could land.

The fetch takes one branch, the base, not the whole remote, and is bounded at 20s (a
healthy no-op fetch of this project measures 1.2s to 1.4s). One repository's fetch counts as
fresh for a minute, so a dispatch of eight threads in one project pays for one round trip,
not eight. The record names the branch it took: a fetch of `main` is no answer for a project
that works from `feature`.
A fetch that *failed* is not remembered: the next thread tries again, because a blip of one
second must not decide where the next seven agents start.
**A fetch that fails never stops the worktree.** Offline, no credentials, a remote that is
down: the worktree is branched from the refs that are here and the thread gets a warning
naming the ref and the commit it really got. An agent that starts stale and knows it can
merge first; an agent that cannot start does nothing at all. Every thread gets that line,
warning or not — "Branched from `origin/main` at `774c764`, fetched from origin just now."

`--no-track` keeps `origin/main` from becoming the new branch's upstream, which would make
`git push` under `push.default=simple` refuse it.

A worktree that cannot be created (no commits, no default branch, a name already taken)
fails the command with an error the TUI shows. It is never silently downgraded to a shared
directory — isolation was the whole point.

A thread that **moves** to another machine gets a worktree there too. When `origin` has the
thread's `covey/` branch, the worktree opens on it, with the commits the source pushed. When
it does not, the thread starts from the default branch, and its transcript says where the
old branch's commits are. A branch the destination held from an earlier visit is moved to
what `origin` has. The source gives its worktree back when the move is marked; the branch
stays. A machine with no project for the repository clones it first, from the URL the
export carries.

## Dropped files: read on the client, carried to the machine that works

A terminal does not hand a program the bytes of a dropped file. It pastes a path, and that
path names a file on the machine the **client** runs on. The daemon may be somewhere else, so
covey reads the file where the drop happened and carries the bytes inline, in `turn.send`.

`packages/tui/src/attachments.ts` does the reading. A pasted chunk becomes a drop when every
token of it rejoins into a path that names a file or a directory here; a chunk that names
nothing stays prose, and a chunk a terminal wrote in two goes joins onto the seam the last
paste left (`readSplitDrop`). A path that ends at a separator is never a directory drop,
because that is what the front half of a cut path looks like and the directory it names is
real.

Three shapes go over the wire, all as one `Attachment`:

- **A file.** The bytes, base64. Over 1 MB covey tries `gzip` and keeps the result when it
  saved more than a tenth, so a log or a source file costs a fraction of its size and a
  photograph costs nothing extra. `packing` says which.
- **An image over the API's own limit.** Scaled to `SHRINK_LONG_EDGE` with `sips`, `magick`,
  `convert` or `ffmpeg`, whichever the machine has, because the API scales anything past that
  down before it reads it. When no tool is there the image still goes, and a warning says the
  model will read it as a file rather than see it.
- **A directory.** One attachment per file under it, each carrying the path it had inside and
  all sharing one `dir`. Not an archive: the point is for the agent to open the files, and an
  archive is one more step before anybody can. `.git` and symbolic links never go, and a
  directory over `MAX_DIRECTORY_FILES` is refused by count rather than read for a minute.

Three limits, not one. `MAX_ATTACHMENT_BYTES` (32 MB) is what covey carries *inline* on one
drop, and it bounds the websocket frame too: 32 MB of bytes is about 43 MB of base64, under
the 64 MB the socket accepts. `MAX_UPLOAD_BYTES` (512 MB) is what covey carries at all, over
`POST /upload` and with the reader's word. `MAX_IMAGE_BYTES` (5 MB) is what the model may be
shown. The first two were one number, which is why a 6 MB screenshot was refused outright
instead of travelling as a file; the first and the second were one number too, which is why a
phone could not send a video at all.

The daemon writes what arrives into the thread's **file store**, `<cwd>/.covey/threads/<thread
id>/files`, where `cwd` is the worktree the thread's session runs in
(`materialiseAttachments`). The file keeps the name it was dropped under, a second file of
that name becomes `shot-2.png`, and a directory becomes a folder. Three things follow from
the store being in the worktree rather than in the daemon's data dir: the agent opens a
dropped file with a path it can guess, the files go when the worktree goes, and
`.covey/.gitignore` — one line, `*` — keeps every one of them out of `git status`, out of a
diff, and out of a turn checkpoint. Nothing off the wire reaches the filesystem unchecked:
`..`, a leading separator and a drive letter are cut out of every name first, and the bytes
are counted against the same limit the client applies.

`attachmentBlocks` then builds the turn. An image under the API's limit becomes a real
`image` block; everything else is a line that names the file and its path relative to the
agent's own cwd, and a dropped directory is one line with the count, not one line per file.

### A file too big to carry inline

Above `MAX_ATTACHMENT_BYTES`, covey **asks the reader**, and the file then does not go inline
at all.

Both halves of that sentence come from the same fact. Inline is base64 inside the `turn.send`
command, so the sending client holds the file, its base64 and the whole command at once, and
so does the daemon — about four times the file on each end. A phone with a recording of a bug
cannot pay that, and shrinking is no answer: `shrinkImage` scales a photograph down to what
the model would have read anyway, and there is nothing like it for a video.

So the bytes go up on their own, before the message. The client streams the file to
`POST /upload?thread=…&name=…` on the daemon that holds the thread, which writes it straight
into that thread's file store and answers with the path it wrote
(`packages/daemon/src/threadUpload.ts`, `reserveUploadPath`). The `turn.send` behind it
carries that path and no `data`, which `materialiseAttachments` already reads as "the bytes
are here". Neither end ever holds the whole file, and that is the whole reason the ceiling can
be as high as it is: it bounds a worktree's disk and the reader's patience, never a frame.

The route's rules:

- `authenticate` is the whole gate, exactly as it is for `/file`. A client that may
  `terminal.open` a shell in the thread's working directory may already write every file in
  it, and `webEnabled` has no say — the daemon that holds a thread is very often not the one
  that served the page.
- The name is cut to one plain segment by the store's own rule, so nothing can write outside
  it.
- `content-length` decides nothing. The header is the client's claim about the body, so the
  body is counted as it arrives; a request over the ceiling is stopped mid-flight. The header
  is still read first, as a courtesy, so a reader who picked a 2 GB file hears about it at
  once instead of after the 2 GB.
- A write that is refused or cut short takes its half-written file with it. A truncated video
  left in the store is one the agent reads as whole and `/file` serves.
- The stream opens `wx`. `reserveUploadPath` creates nothing, so two clients uploading one
  name to one thread at the same moment are both handed `clip.mp4` and under `w` the second
  would truncate the first. `EEXIST` is then the one failure that must *not* remove the file,
  because this request wrote none of it — removing it would take the winner's whole file.

The reader is asked once per drop and the question is the same question in all three clients,
so its words are `largeDropPrompt` in `@covey/client` — the name, the size, where the file
goes, and that the agent is warned. The *asking* is each client's own (a pick overlay in the
terminal, `confirm` on the page, an `Alert` on the phone), and so is the upload, because only
the platform can stream a file it holds without reading it first: `uploadDrop` from a path,
`uploadInBrowser` from a `File`, `uploadFromDevice` from a `content://` URI. All three report
progress, because four minutes of one unchanging line reads as a client that has hung.

Nothing of a large file is ever read to decide any of this: the size the picker reported is
what decides, and the byte count after a read is only the net under a picker that reported
none. A dropped *directory* over the cap is still refused rather than uploaded — a tree of two
hundred files is not the one video this is for.

Two rules about the chip, and a reader cannot undo either.

The chip an upload leaves **carries the paths it stands for** (`TaggedAttachment.paths`), like
every other chip. Without them `revealDrop` can never match it, and then pasting the path a
second time — the reader's one way back from a file to the path — falls through to
`readDroppedFiles`, asks again, and on a yes sends the whole file again. The gesture for
undoing a drop becomes the gesture that repeats it, at the one size where repeating it costs
minutes of the link and leaves a `clip-2.mp4` in the worktree.

And a file **already on its way up is not a new drop** (`splitInFlight` in `@covey/client`,
pure and node-tested). There is no chip until the bytes land, so the window between the yes
and the answer is exactly where the reveal cannot help: the only thing that can is remembering
what is in flight. The *path a file is read from* is the identity there, never the chunk the
reader pasted, because one file reaches the composer by several spellings — whole, cut in two
(#130), or copied in a file manager.

And the agent is told, on receipt. A file over `MAX_ATTACHMENT_BYTES` gets its size on its own
line, and the message gets one `largeFileNote` naming the two costs a reader cannot see for
them: the repository, which keeps the bytes in every clone for good, and anywhere outside the
store, which the worktree's cleanup does not reach. The store itself costs nothing, and the
note says so — that is what makes the warning actionable rather than a thing to work around.
Once for the message and never once per file: a note repeated four times is a note read none
of the four.

In the composer a drop is a **chip** — `[shot.png]`, `[notes/]`, or `[shot.png — not on this
machine]` when it failed — spliced into the draft at the caret. The chip is ordinary text and
nothing protects it: delete it and the file goes with it on send (`keepTagged`). Backspace and
delete take a whole chip in one key, because a chip is one thing on the screen and a chip half
deleted is a file dropped with nothing said. Every file of one directory shares one chip.

### The way back to the path

A path is two things to a reader: the file to send, and the thing to write *about*. covey
reads it as the file, which is what was meant nearly every time and leaves a chip and no path
on the screen the rest. Two routes give the path back, and neither attaches anything.

**Paste the same path again and the chip becomes the path**, where it stood (`revealDrop`) —
the drop's half of the rule a pasted block already follows. A chip records the paths it stands
for (`TaggedAttachment.paths`), so what is compared is the paths a chunk *names* and never the
characters a terminal happened to send: a path written in two goes reveals from the join as
readily as from the whole chunk, and the half standing in the draft goes with it. The chip goes
and the file goes with it, because the chip is the only record of the file. Nothing is read off
the disk to decide it — `droppedPaths` is a `stat` per path and no more, and reading a file
covey is about to let go of is megabytes for nothing.

**shift+ctrl+v, and shift+cmd+v where the terminal hands the key over**, reads the clipboard as
text alone (`readClipboardText`): a copied file gives its path, text gives itself, and a
picture says it has no text rather than attach itself behind the reader's back. No picture is
ever *read* on this route — the readers take a `textOnly` flag for it — because the answer is
that one sentence either way, every failure of such a read is the other key's sentence (a size
limit the reader never asked about reads as the key having attached the thing), and on a Mac
with no `pngpaste` the picture route writes the whole pasteboard to a temporary file and
converts it. That modifier
reaches covey only under the kitty keyboard protocol, because the terminal's own paste hands
over characters and no modifier — which is why the paste-again rule is the one every terminal
has, and why it is not a fallback for the key but the ordinary way.

**Not yet:** the bytes live on exactly one machine. A thread that moves takes its timeline but
not its files, and no client can ask for a file back. #85 has the shape of the content-addressed
store that would fix both.

### A pasted block is a chip too

A stack trace, a log, a whole file: a person pastes one so the agent will *read* it, not so
they can look at it. Two hundred lines in the draft push the transcript off the screen and
scroll the composer's own window, so the sentence being written goes with them. So a paste of
**more than two lines** goes aside and the draft gets `[pasted 200 lines]` in its place
(`packages/client/src/paste.ts`, `AppState.pendingPastes`). `sendMessage` puts the lines back
where the chip stood (`expandPastes`), so the agent reads what was pasted and never the chip.

Three lines, because one line and two read as part of the sentence: a path, a branch name or a
two-line error is something the reader is writing *with*, and a chip there hides text they
want to edit.

It is the same chip as a drop's, by the same rules and in the same code — one tag, ordinary
text, and the tag the only record of what stands behind it. One key deletes it, and one arrow
key walks over it, because a chip is one thing on the screen. A chunk the terminal wrote in
two goes joins onto the seam the last paste left, as a cut path does, so one block makes one
chip and not two.

**Paste the same block again and the chip becomes the text**, where it stands. That is the one
way back to what a chip holds, and the reason a second paste never holds the same lines twice.
The reveal is decided before the seam, because two pastes inside a second is exactly what a
person does when they want to see one.

## Showing a file: the other direction through the same store (#160)

A drop carries a file *to* the agent. `covey show` carries one *from* it — a screenshot of the
bug, a recording of the fix, a chart — to the person reading the thread. Before it, the only
way to let anybody look at an agent's picture was to put it on GitHub with `covey pr open
--attach`, which needs a pull request and is the wrong place for a thing said in passing.

`thread.showFiles` is the call. It answers a **loopback connection only**, like `secrets.env`
and for the same reason: `path` names a file on the daemon's machine, so only something on
that machine can name one. `storeShownFiles` copies each file into the same store a drop lands
in, under the same `safeName`, and a file already inside the store is left where it is. The
copy matters twice over: `/file` serves that store and nothing else on disk, and the agent's
`/tmp/shot.png` will not outlive the turn while the transcript has to keep saying what it said.
128 MB a file and twenty files a call — the bytes never cross the socket, so the cap is not the
frame size; it is there so a runaway agent cannot fill the worktree.

What lands in the timeline is an ordinary **note** with `files` on it. Not a new item kind: a
client older than the field paints the note's text and nothing else, where a kind it had never
heard of would paint nothing at all. A note carries no `groupId`, so a picture is never folded
away into a chain row. The note's text is the `--text` line and may be empty; then the files
stand alone.

Every client already knows how to load one, because the route is the one dropped media uses.
The web client paints an image as an image and a video as a player, the same `attachedEl` a
message's drops go through. The TUI cannot paint either, so it names each file and hangs an
OSC 8 link on the name — `threadFileUri`, pointing at `/file` on the *thread's own* daemon,
with the token the client dials that machine with, because a browser sends no Authorization
header. That is the case a `file://` path cannot serve, and it is the common one: a TUI on a
laptop, a daemon on another machine, and a ctrl+click that opens the screenshot in the
reader's own browser.

## Thread titles

A thread's first message names it. The moment the turn starts the title becomes that
message's first line, so the sidebar is never showing "New thread" while work is happening;
a few seconds later a weak model (`claude-sonnet-5`, `COVEY_TITLE_MODEL` to change it or
`off` to disable) replaces it with a short phrase and the thread is re-emitted like any
other update.

The query runs through the Agent SDK, not the Messages API: it then reuses whatever
credentials Claude Code itself runs on, so nobody needs an `ANTHROPIC_API_KEY` for titles to
work. It carries the message text and nothing else — `tools: []`, `settingSources: []`,
`persistSession: false` — so it cannot touch the working tree, loads no CLAUDE.md, and
leaves no transcript on disk or in the db. It is bounded by a 20s abort and never throws:
a failure just leaves the derived title in place.

`Thread.titleSource` records who named the thread, and so who may name it again (#51):

- `user`: a person typed the title with `thread.rename`. Nothing in covey renames it.
- `auto`: covey took the title from the first message.
- `creator`: a program supplied the title, at `thread.create` or through an issue the
  thread took. Nobody typed it, so it carries no promise.

Two events name a thread, and a turn is neither of them:

1. The first message names an `auto` thread. A `creator` title stands, because a program
   chose it on purpose.
2. An issue the thread takes names the thread `#N <issue title>`, unless a person typed the
   title. This is the redirect: an agent that moves to other work runs `covey issue take`,
   and the row stops naming work the thread no longer does. The same number taken again
   names nothing. An issue named in the same `thread.create` as a title leaves that title.

covey does not re-derive a title when the conversation drifts. A title that changes while
the reader is not looking is a row the reader can no longer find, which is worse than a
stale one. An issue is a fact the thread states about its own work, and it happens a few
times in the life of a thread, not once per turn.

The generator checks the source again before it writes, so a title the user typed is never
overwritten, including a rename made while the model is still thinking. `titleAuto` is still
written beside the source, for a daemon too old to read it. A thread from before
`titleSource` is read through `titleAuto`, and a thread from before that through the
sentinel it replaced (`title === "New thread"`).

## Turn checkpoints and diffs

Before a turn starts the daemon writes a git tree object of the whole working directory
(tracked + untracked, honouring `.gitignore`) using a throwaway index, and pins it under
`refs/covey/<thread>/<turn>/before`. When the turn ends it does the same for `after`.
The user's index, branch and stash are never touched. `turn.diff` runs `git diff-tree`
between the two trees on demand; `LatestTurn.diff` carries the numstat summary for the
sidebar/footer. Refs are removed when the thread is deleted. Non-git projects simply have
no diff.

## Reverting a turn

`turn.revert {turnId}` undoes that turn and everything after it, on both axes:

1. **Files.** Diff the current working tree (a fresh checkpoint) against the turn's
   `before` tree. Files added since are deleted; modified or deleted files are rewritten
   byte-for-byte from the tree with `git cat-file blob`. The user's index is not touched.
2. **Conversation.** The live subprocess is stopped. The SDK's `result` message carries the
   uuid of the user message that started the turn; we store it on the checkpoint and delete
   every transcript row from that uuid onward. The next turn resumes through
   `SessionStore.load()` and the model has no memory of the reverted turns. (If the turn
   never produced a result, we fall back to the user item's timestamp.)
3. **Timeline.** Items from the turn's user message onward are removed and a warning note
   records what happened. Later checkpoints are dropped.

Refused while a turn is running or queued. Verified live: after reverting an edit turn, the
model answers "no" to "have you edited any files in this conversation?".

## Clearing a thread

`/clear` empties the conversation and keeps the thread. It is the first command covey answers
itself: `COVEY_COMMANDS` in `@covey/client` is the list, one list for every client, and each
entry carries `source: "covey"` so the send path can tell a command it must run from a line it
must hand to the agent. A covey command hides the SDK command of the same name — Claude Code
has a `/clear`, and that one empties the model's context and leaves covey's transcript on the
screen, which reads as a command that did nothing.

`thread.clear` is the command. What goes is the conversation and the memory of it: every row
of `items`, the live subprocess, and the transcript that subprocess would resume from. The
thread then holds a new `sessionId`, so `startSession` finds no transcript and starts rather
than resumes. What stays is everything else the thread is — its id, its project, its worktree,
its branch, its secrets, its issue and its pull request. The turn checkpoints stay as well:
they name real git trees, and the clear touches no file.

One `thread.cleared` event says it, not an `item.removed` per item, because a long transcript
would be a thousand events for one act. A client that reconnects reads it after the upserts it
replays, so it ends with an empty map either way.

An automatic title goes back to `New thread` with `titleAuto` true, and the next message
names the thread again through the path a first message takes. That needs no change in
`startTurn`: it asks `titleIsAuto(t) && (firstMessage || t.title === "New thread")`, and the
title alone answers both halves. So `lastMessageAt` is left alone, which is what keeps the
thread where the reader left it — the sidebar orders a project's threads by that field.

A title the reader typed is never taken back. `titleAuto` records whose title it is, a rename
clears it, and every other writer of a title asks first; a name the clear took would be a name
nothing could give back, because it is in no row and there is no undo.

Refused, with `busy`, while a turn is running or a message is queued, for the reason
`turn.revert` is: the rows it removes are the ones a running turn is still writing.

## Dependency policy

See README → "the 7-day rule". pnpm's `minimumReleaseAge` enforces it at resolution time;
`onlyBuiltDependencies: []` blocks install scripts; `scripts/pkg-age.mjs` re-audits the
committed lockfile in CI so a misconfigured workspace file or hand-edited lock is caught.

## Messages sent mid-turn

A message typed while the agent is working goes *into* the running turn rather than behind
it. The CLI takes queued user messages off its input stream between tool rounds and folds
them into the turn in flight, so a correction lands at the next tool call instead of after
however long the turn has left to run.

`turn.send` on a running thread therefore hands the text straight to the live session
(`ClaudeSession.foldIntoTurn`) and persists the user item with `folded: true` and **the
running turn's `turnId`** — one turn, one checkpoint, one diff, because that is what the SDK
reports back. `finishTurn` clears the flag; the transcript shows "going in at the next tool
boundary" until then. A folded message is not a revert point, so the revert picker skips it.

The old queue survives as the fallback for the case folding cannot cover — a thread marked
running with no live session behind it (`turn.cancelQueued`, `Thread.queuedTurns`, and the
rebuild-from-`queued`-items-on-restart all still apply there).

## Backgrounding a tool call

`turn.background {toolUseId?}` calls the SDK's `Query.backgroundTasks()`, which is what
ctrl+b does in the CLI: every blocking tool call answers immediately with "running in the
background", the turn carries on, and the work reports back later. Without a `toolUseId`
every foreground call moves, which is the binding the TUI uses.

The daemon learns what happened from the CLI's task stream: `task_started` is the only
message carrying both a task id and a `tool_use_id`, so the pair is kept in `ClaudeSession`
and every later message (`task_updated` with `patch.is_backgrounded`, then
`task_notification`) is matched back to its timeline row through it. That row grows a
`ToolCallItem.background` record — `status` goes to `completed` the moment the turn stops
waiting, so `background.state` is what tracks the work itself. A notification for a task
with no row here becomes a plain note instead, unless the CLI marked it ambient.

## A turn no message asked for (#156)

A background task reports, the CLI hands the notification to the agent, and the agent
works again: it reads files, runs commands and writes prose. covey asked for none of
it. `ClaudeSession.currentTurnId` went to `null` at the result that ended the earlier
turn, so without a rule for this the items land under no turn at all. Measured on a
live thread: 52 items over 34 minutes, every one of them with `turnId: null`, the
`turns` table empty for the whole stretch, and the thread reading idle while the agent
wrote.

So the CLI's output opens a turn. The first message that says this process is writing —
model output, a tool result, or a command the CLI answered itself — asks the sink for
one (`openUnpromptedTurn` → `SessionSink.onUnpromptedTurn`), and the engine mints a turn
id, puts `latestTurn` in `running` and emits the thread. The next `result` ends it the
way it ends any turn, so the tokens are differenced, the row is stored and the thread
goes back to idle. `sessionBusy` then sees the work in the thread's own state, rather
than leaning on `ClaudeSession.answering` alone.

Two rules hold it up:

- The turn is marked. `LatestTurn.unprompted` is what lets a client say why a thread
  nobody wrote to is busy: the TUI's activity row says "a background task woke this"
  and `threadStatusLabel` reads "background work" on the phone and on the page.
- The tail of an interrupted turn opens nothing. `interrupt()` closes the turn before
  the CLI answers, so the lines that still arrive would open a turn of their own and
  leave the thread running after esc. `ClaudeSession.interrupted` stands in front of
  that, and the next result and the next turn both clear it.

Such a turn has no checkpoint and therefore no diff. A `before` tree captured at the
moment covey noticed would be a snapshot of a working tree the agent had already
changed, which reads as a diff and is not one; `turn.revert` refuses a turn with no
checkpoint for the same reason.

## A timer a thread sets on itself

A thread wakes when somebody writes to it, or when covey does. Nothing else. So an
agent that starts work it cannot watch — a twenty-minute build, a deploy, a test run on
another machine, a rate limit that clears in an hour — has to arrange its own return,
and every way it had of doing that was a guess. A watcher on a process that turned out
to be the wrong one. A poll inside the turn, which is the turn spent and a reader left
watching a spinner. A background task, whose end is the task's end and not the work's.

`covey timer 10m --note "the CI run on main"` is the honest version, and it is the
watch's own rule with a clock in place of a pull request: the daemon holds the record,
the thread stops its turn, and a turn arrives when the time is up. That turn starts
`covey timer:`, as the watch's starts `covey watch:`, and carries `system: true`, so
every client paints it as covey's own words.

**The record is on the thread.** `Thread.timer` is the whole of it — the length asked
for, when it was set, when it is due, the reader's note, and whether it has fired — so
`fireTimers` reads the rows and re-arms nothing. A daemon that restarted, or was
switched off for an hour, fires a timer that came due while it was gone; a `setTimeout`
would have lost it. It rides on the watch tick (`WATCH_TICK_MS`, fifteen seconds)
rather than taking an interval of its own: a timer is a minute at its shortest, so
fifteen seconds is close enough, and a second interval would wake a sleeping daemon
every few seconds to find nothing.

**A timer fires once.** `firedAt` is what says it has, and it is why the record stays on
the row instead of going. Two things read it. The next timer counts the chain from it
(`round`), so an agent waiting for the eleventh time in a row is told it is, and a
reader can see a loop. And `covey timer` can answer "the 10m timer fired four minutes
ago" to the very agent that turn woke, where "no timer" would read as covey having lost
the thing that woke it. What covey therefore has to say in the turn, and says twice, is
that a turn which ends with the work unfinished and no new timer is a thread nothing
will wake again.

**A due timer waits for an idle thread.** `threadIsBusy` stands in front of the
dispatch, and a timer that is due stays due until the thread stops. A thread that is
working does not need waking; a thread stopped on an approval is waiting for a person
and not for a clock; and a turn asking "is that build done yet?" must not land behind
one the reader is reading. Nothing is lost by waiting, and the next tick is fifteen
seconds away. The row says nothing about the clock while it waits, because
`threadOnTimer` is false for a busy thread: a thread stopped on an approval paints the
approval, which is the thing a person has to act on.

**The row is read again as each timer's turn comes round.** The dispatch is not short —
it revives a worktree, starts a session and takes a checkpoint — so by the time the
second thread of a batch is reached, the row read at the top of the sweep is seconds
old, and writing that copy back would undo whatever else had touched it. Two things
really do touch it. `pollWatches` runs on the same tick, so a watch cursor and the round
it had just spent would be rolled back and the same news delivered a second time. And a
reader who writes to the thread meanwhile would have `status`, `latestTurn` and
`lastMessageAt` rolled back under their own running turn. So each thread is read again
and tested again — still a timer, not fired, not archived, still idle — and it is that
row that is written. `pollWatch` keeps the same rule for its own long read, and states
it in the same words.

**A thread on a timer is not finished.** `threadIsFinished` reads `threadOnTimer`
exactly as it reads `threadReviewing`, and for the same reason: the thread ended its
turn on purpose, with work running somewhere else and covey holding the only thing that
will wake it, so it is not the reader's again. No bell rings, no phone lights up
(`threadNews` answers `waiting on a timer` with `wants: false`), and all three clients
say so in one sentence — `timerLine` in `@covey/client`. The terminal dims the row and
marks it `◷` in the status cell; the page and the app take the green dot off it and
paint the line beside the title; the open thread's composer carries `◷ 7m` beside the
branch. The note is what the dim is for: a reader looking at a quiet row has to be able
to tell a thread waiting on a deploy from a thread that is stuck.

**One minute to six hours, refused by name.** Under a minute is a wait that belongs
inside the turn the agent is already in, and it would cost a whole session to say
nothing. Over six hours is a person's to come back to. The daemon checks the bounds
itself rather than trusting the CLI, and it refuses rather than clamping: a timer
quietly moved is a timer the agent waits the wrong length for with nothing on screen to
say so. The four ways a time can be unreadable are four sentences (#132) — nothing
given, not a time, too short, too long — because one word for four problems is what
makes an agent try the same spelling again.

**One timer per thread**, because a thread waiting on two things is waiting on the later
of them and there is nothing a reader could read in a list of them. A second set
replaces the first and carries the chain on.

**Archiving and `/clear` take it**, where the pull request, the branch and the secrets
survive both. Archiving is "I am done here" and a timer would answer it with a turn, so
the record goes rather than waits — a thread brought back a day later must not meet a
timer that came due while it was away — and a timer set *on* an archived thread is
refused by name. A clear empties the conversation, and the work the timer's own note
describes was written in the transcript it just emptied.

`packages/cli/src/timer.ts` is the agent's face, `packages/daemon/src/timer.ts` is what
the turn says, and `packages/client/src/timer.ts` is the words every client shares. The
CLI, the `/covey` skill and **both preambles** change together: the moment a session
needs this is the moment it is about to end a turn with a build still running, and a
model that has not loaded the skill writes `sleep 600` instead.

## A decision a rule's command makes (#313)

A small decision model (#206) can spare a thread a turn for a mechanical job: a base that moved, or a push that left the diff as it was. Covey built two such uses into the daemon once. They were the reader's choices written as covey's code, and the next reader wants another one: a merge queue, a label, a triage. So covey now builds no use of the model. It gives the rules what a use needs, and each use is an extension.

### The parts

- **`covey decide`** (`decision.ask`) asks the machine's model typed questions about a state: `noul`, `choice` and `score`. The daemon finds the key and calls the host, and the caller gets each answer with `p`, the probability of the answer, and `sure`, which is true when `p` meets the machine's threshold. The caller never sees the key. A failure names its cause, and the caller treats it as "no".
- **`"handles": true`** on a `run` action makes the bus wait for the command and read its last line as a verdict: `{"handled", "note", "turn", "push"}`. A handled event takes no more actions, so no turn goes for it. Any other output is "not handled".
- **`"worktree": true`** runs that command in the thread's worktree. Covey starts it only on an idle thread and holds the thread while it runs, so a message waits in the queue and goes when the command ends. An archive, a move or a `/clear` from the reader is refused until then; covey's own archive after a merge (`archiveWhenIdle`) waits.
- **`"push": true`** in the verdict asks covey to push. Covey pushes `HEAD` to the thread's own branch and to no other ref, never the base and never with force, and undoes the command's commits with `git reset --keep` when the push fails.

### The rules

1. **A decision subtracts and never adds.** A command can take its event out of the batch. It cannot make covey do an act that covey would not do: a merge of a pull request is still the `merge` action, and it still waits for the checks and the review.
2. **Nothing is handled in silence.** A handled event always writes a note, the command's own or covey's. A hidden reviewer's note goes to the author's thread too.
3. **Every doubt lets the turn go.** A command that fails, times out or prints anything but the verdict changes nothing. So does a push covey could not do.
4. **The model chooses no command.** It answers a question. The command decides what the answer means, and the reader approved that command.

### The samples

`examples/extensions/merge-base` merges a base that moved into the thread's branch on a sure `do`, and asks covey to push. `examples/extensions/review-pass` stops the reviewer's turn for a push that left the diff of the pull request as it was, byte for byte. Both are off until a person copies and approves them, and each README lists the rules it keeps. `sampleExtension.test.ts` runs each script against a real repository, and `reviewLoop.test.ts` runs the review-pass sample through the engine.

## Folding a chain of tool calls away (#149)

A *chain* is the run of tool calls and thoughts the agent made between two things it
said. The transcript folds one into a single row that says, in a sentence, what the
chain was for — and the rest of the turn reads as what the agent said, with one row
where the machinery used to be.

The daemon marks the chains. `ChainTracker` in `activity.ts` decides which chain an
item joins and `Engine.persistItem` writes the answer to `ItemBase.groupId`, the id of
the chain's first item. Prose, a user message, a question and an approval close the
chain and join none: a reader must not lose one of those to a fold. A chain never spans
two turns. An item already on disk keeps the chain it was filed under, because a
streaming item is written many times and must never move.

The sentence comes from a weak model, exactly as a thread title does
(`summariseActivity`, beside `title.ts` in shape and in reasoning): one throwaway query,
no tools, no settings files, `persistSession: false`, and `COVEY_ACTIVITY_MODEL=off`
turns it off. It runs when the chain closes and lands on the head item's `groupSummary`,
which reaches the clients as an ordinary `item.upserted`. **Only the tool calls go to
the model** — their names and the one-line summaries `toolSummary.ts` wrote. A thought
folds away but its text is never read and never sent. Until the sentence lands, and for
good when the model is off or failed, the client paints one it derived from the calls
themselves (`chainLabel`), so a folded row always says something.

Three depths, and the reader moves between them one tap at a time: a chain row opens
into the items it holds, and an item opens into what went in and what came back.

A **level of detail** says which of those are open before anybody taps. `Lod` in
`@covey/protocol` names the four — `minimal`, `compact` (the default), `steps` and
`full` — and `timelineRows` in `@covey/client` is the fold itself: pure, node-tested,
and read by the TUI and the web client both, so a chain starts and ends in the same
place on a phone as on a laptop. The rows a reader has changed from the level's default
travel in a `toggled` set rather than a list of open rows, because at `full` a tap
shuts a row instead of opening one.

The level is a preference of the *device*, not of the machine: it travels in no command
and no event. The TUI keeps it in `prefs.lod` and cycles it with ctrl+o; the web client
keeps it in `localStorage` and offers it as **Detail** at the head of the settings page.
`startingLod` reads the `prefs.toolsExpanded` this replaced, so a reader who had every
call showing keeps `full`.

`layoutTranscript` turns those rows into lines, and returns a `toggles` map of line
index → fold key beside the lines themselves — for the same reason `sidebar.ts` returns
painted cells: the click hit test and the painter have to agree on which row is where.
No two rows share a key: a chain's is `chain:` and then its id, never the head item's
own id, or one tap would open both.

## Archiving threads

`Thread.archivedAt` is the only state; the sidebar does the rest. Archived threads leave
their project's thread list for an **Archived** folder inside that project — below its live
threads and inside its fold, so folding the project takes the archive with it — furled until
the user opens it (the fold state lives in `prefs.expanded` under
`${machine}:${projectId}:archived`, defaulting closed where projects default open). Opening
an archived thread is an ordinary selection — the transcript is untouched by archiving.

Archiving is "I am done here", so the thread gives its worktree back rather than leaving a
checkout behind for every thread ever finished: the session is stopped and `git worktree
remove` takes the directory, keeping the branch and every commit on it. It is never forced —
git refuses while the tree holds modified or untracked files (ignored ones like
`node_modules` do not count and go with it), and a tree we cannot remove safely is one we
keep. Either way the thread records what became of it in a note at the end of its
transcript, and keeps its `worktreePath`: that is where the worktree goes back.

A running turn is not archived at all — `thread.archive` fails with `busy` and asks for the
turn to be interrupted first, because the agent is working in the directory that would go.

Sending a message un-archives: `turn.send` clears `archivedAt` before it starts the turn, and
`startTurn` puts a missing worktree back at the same path on the same branch before working
out where to run, so a thread picked up months later runs where every earlier turn did. Turn
diffs survive the gap either way: checkpoints are trees in the repo, which outlives the
worktree they were taken in, so `turn.diff` reads them from the project checkout when the
worktree is gone.

## Archiving projects (#204)

`Project.archivedAt` is the only state, and the sidebar does the rest — the shape *Archiving
threads* has one level up. An archived project leaves the list for one **ARCHIVED** section at
the foot of its fleet, above the machines, furled unless the reader opens it (`prefs.expanded`
under `projects:archived`, scoped by fleet for every fleet but the default, the way
`machinesKey` is). `x` on the project row asks first, because the act takes a whole subtree off
the screen; `x` on a row inside the section brings it back and asks nothing, because that puts
a row on the screen the reader is already looking at.

Nothing else moves. The clone stays, the threads stay with their worktrees and their branches,
the secrets stay, a session that is running goes on running, and a pull request covey watches
is still watched. That is the whole point of it beside `project.delete`, which takes the rows
and the threads away for good.

Three rules come out of that:

- **The row is the pool, so the archive is the pool's.** `archiveProject` sends
  `project.archive` to every machine of the group, and `ProjectGroup.archived` is true only
  when every member's record says so. A machine that was away has not been told, and showing
  the project is the safe direction: nothing is then hidden by a write that did not land. That
  machine is named in the notice, with what the row does meanwhile — `threadCommand` has
  already said `not connected`, and those two words name neither the machine nor the project.
- **The fold still says what needs a person.** Archiving stops no work, so the section carries
  the attention dot a furled project row and a furled fleet row carry, summed over what is
  inside it. Without that a reader could put a running turn somewhere they cannot see it.
- **Covey never puts new work inside a fold the reader is not in.** `n` on an archived project
  brings it back before it makes the thread, and so does a move. Those are the only two doors
  into a project, and a move is the one where the reader cannot otherwise see the state they
  are choosing — the destination pick lists every project on the target machine by title — so
  that pick marks an archived one `archived`, the way it already names the base a sibling
  project works from.

The page and the phone paint no archived project, and no thread of one (`projectRows` in
`packages/web/src/state.ts`). Neither client can add or remove a project either — both are the
TUI's — so what they owe the reader is the list the TUI shows them, and not a row they have
already taken off it.

## Notifications

Purely client side: when a thread that is not on screen transitions to waiting-on-approval,
completed, or error, the TUI rings the terminal bell, shows a notice, and marks the sidebar
row until it is opened. `prefs.quiet` disables the bell.

## Tests

`pnpm test` runs unit tests for the pure modules and an integration test that boots two
daemons on loopback with throwaway data dirs and exercises the protocol end to end, including
export → import → markMoved. `COVEY_LIVE_TESTS=1` adds a real Claude turn that checks
streaming, queueing, and diff capture.

## Known gaps / roadmap

- **Windows**: paths, config dirs and the Tailscale binary lookup are in place; `git worktree`,
  signal handling and the alternate-screen escape are untested there.
- **Other agents**: the daemon drives ACP agents (#250), and `covey admin thread create
  --agent` makes a thread on one. No client offers the agent in its pickers yet, and a
  thread's agent is not painted on its row. `MachineCapabilities.agents` says which agents a
  machine has, for the picker to read.
- **Attachments**: drag-and-drop attaches a file of any type, and `ctrl+v` attaches what the
  clipboard holds — a copied file, image bytes of any type the model takes, or text, which
  goes back through the drop parser so a copied path becomes the file it names. With shift it
  pastes the clipboard as text alone, and pasting the same path again gives the path back.
  macOS reads
  the pasteboard with its own `osascript` and `sips`, and with `pngpaste` when it is there;
  Linux needs `wl-paste` or `xclip`. There is still no reader for Windows.
- **Local repositories**: a project whose bare repository lives on one machine, with the
  others in the pool pulling from it. The others would have to reach that machine's
  repository, over ssh or over git served by the daemon, and daemons do not talk to each
  other. The upgrade to a remote is easy once it exists: set the remote URL on every member
  and push once.
- **An issue claim every machine can see**: `thread.takeIssue` refuses a number another
  live thread holds on the same machine, and no further. Daemons do not talk to each other,
  so a claim across the pool needs a record on GitHub (an assignee, or a comment), which
  nothing writes yet.
- **A webhook for the watch**: a daemon on a tailnet has no public address, so the watch
  polls. A webhook needs an ingress, and would only make the poll rarer.
