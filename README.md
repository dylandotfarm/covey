# covey

A multi-agent terminal UI for Claude Code, built from scratch on the official
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk).

![The covey TUI. A message goes into the composer, a thread works through it —
tool calls folded into one row each, prose between them — and the pull request
it opened comes back as a message when the automated review signs off.](docs/media/demo.gif)

*One thread, from the message to the pull request. This is a replay of a real
covey thread in this repository — the one behind pull request
[#222](https://github.com/dylandotfarm/covey/pull/222) — with the sidebar of a
working machine beside it.*

- Left sidebar: projects → threads, with the machines below — and a row per fleet above
  them once you have more than one. Many threads run concurrently.
- One small daemon per machine. The TUI connects to any number of them at once.
- Tailscale-native: a daemon bound to your tailnet accepts peers that `tailscale whois`
  says belong to you. No tokens to copy on a personal tailnet.
- Threads can be **moved between machines** and resume with full memory.
- A control panel per machine: update it from git and restart its daemon without leaving the
  TUI, and set the model and permission mode new threads there start with. The client can
  update and relaunch *itself* the same way — no quitting to pull and build.
- Per-turn diffs from git checkpoints, message queueing while a turn runs, and a bell when a
  background thread needs approval or finishes.
- A web client for a phone, served by the daemon on your tailnet or LAN: the same projects
  and threads, one open at a time, to check on the work and start a new idea from anywhere.
- Runs on Node 22+ with zero native dependencies (Linux, macOS; Windows-friendly paths and
  process handling, untested there).
- An experimental **desktop client in Rust**, styled like the TUI but drawn in a window, so a
  screenshot in a transcript is a screenshot and the mouse reports pixels. It runs beside the
  TUI and replaces nothing — see [docs/DESKTOP.md](docs/DESKTOP.md).

![The covey TUI. Four threads across two projects take a message each and work
at the same time, and the last panel is the diff of one turn.](docs/media/threads.gif)

*Four threads, two projects, one machine. Each thread works in its own git
worktree, so they never collide, and `d` shows what a turn changed.*

## Quick start

Covey runs the Claude Code you installed, so install it first and sign in once
(`curl -fsSL https://claude.ai/install.sh | bash`, then `claude`). Your `claude update`
reaches every covey thread at its next session.

One machine, from a fresh clone:

```bash
npm install -g pnpm@12.4.0               # once per machine; pnpm then keeps itself on the pinned version
git clone https://github.com/dylandotfarm/covey.git && cd covey
pnpm run setup                           # installs, builds, and puts `covey` on your PATH
covey                                    # opens the TUI; starts a local daemon if none is running
```

The first time the TUI meets a machine with no project, it opens the **covey chat** and
shows the setup checklist of that machine: Claude Code, `gh`, Tailscale, and two optional
tools. Each row that is not ready gives the `!` command that mends it, for example
`!claude /login`. Type that command in the chat, and covey runs it there. `covey setup`
prints the same checklist in a terminal.

The covey chat is the thread that the `covey` title row at the top of the sidebar opens. Its
subject is covey itself: ask it to make a project, to start a thread, or what your threads
are doing.

Then press `a` in the sidebar to add a project, and `n` to start a thread in it. A project
is a clone of a repository, or a **local project**: a directory with no repository, where
every thread of the project works.

`pnpm run setup` links a small launcher (`bin/covey`) into a directory of yours that is
already on your PATH — `$PNPM_HOME`, `~/.local/bin` or `~/bin`. If none of them is on the
PATH it says so and prints the line to add. To have it write that line for you:

```bash
pnpm run setup --add-to-path             # appends to ~/.zshrc, ~/.bashrc or config.fish
pnpm run setup --bin-dir ~/bin           # or choose the directory yourself
```

The launcher always runs the checkout it was linked from, so `git pull` is enough to update
it. Run the setup again only if you move the checkout. To install without it, run the entry
point directly:

```bash
pnpm install && pnpm run build
node packages/cli/dist/index.js
```

Every session the daemon starts gets the `/covey` skill, from `plugin/` in the same checkout:
an agent inside a covey thread knows how to take an issue to a merged pull request with
`covey issue take` and `covey pr open`. A brief is then one line: `/covey take issue 94 to
completion, automerge when done`.

![Two covey threads take an issue each at the same time. A brief goes into the
composer, the agent runs covey issue take, reads the issue with gh, edits the
code, runs the tests, and covey pr open puts the pull request
up.](docs/media/issues.gif)

*Two threads, two issues, one brief each. The second one works on covey itself:
it takes issue #47, fixes the editor, runs the suite, and opens the pull
request. covey then watches that pull request and sends every checks verdict,
review and comment back to the thread as a turn.*

After that first build you never have to quit to update: `ctrl+k → "Update covey"` pulls,
rebuilds, restarts the local daemon and relaunches the client in place. `covey update` does
the same from a terminal.

### More machines

On another machine on the same tailnet, set it up the same way, then run the daemon there:

```bash
covey daemon                             # foreground daemon, binds to the tailnet IP
covey info                               # prints the pairing hint and the fallback token
```

Back on the first machine:

```bash
covey machines add ws://other-host.your-tailnet.ts.net:3790 --name other
```

Outside Tailscale, append `--token <token from covey info>`.

`covey info` prints the token only in a terminal of your own. In a covey thread, in a `!` command and in a pipe it prints `hidden`, because an agent would read the token into the model and the transcript. The token is in `token` in covey's data directory, not in `daemon.json`. covey also replaces the token of each machine with `[secret]` in everything it stores. To give a machine a new token, run `covey token rotate` on it. The command puts the new token into the peer list of each other machine that answers, and prints no token.

### Fleets

One tailnet may carry machines that have nothing to do with each other — the ones at work
and the ones at home. A **fleet** is the line between them. Every machine starts in the
fleet called `covey`; a machine's control panel moves it to another, and the command
palette makes one ("New fleet") and adds a machine to it by its tailnet address.

The sidebar then grows one more level: a row per fleet, with its own projects, its own
machines and its own fold. Nothing changes until you make a second fleet.

The line is real. The repositories covey offers for a new project come from the `gh` on a
machine *in that fleet*, so your work login never lists work repositories into the tree at
home. A repository cloned in both fleets is two projects, with their own threads. And a run
places its members on the machines of its own fleet.

### On a phone

![The covey web client on a phone. The list follows two threads that start
elsewhere, a tap opens a conversation, the composer sends a message, and the
settings of that conversation come up from the foot of the
page.](docs/media/phone.gif)

*The same machines from a phone. The list follows work that starts anywhere, and
the composer sends from anywhere.*

One machine serves a web client at `http://<machine>:3790/`. Turn it on from
the TUI: press enter on the machine row, then choose "Web server: off". The machine's info
card shows whether it is on and at which address, and starting it on a second machine stops
it on the first, so a phone always has one address to keep. `covey info` prints the
address. On the tailnet the phone needs no token: the daemon accepts it because
`tailscale whois` says it is yours. On the LAN, run the daemon with `--bind all` and open the
URL that carries `?token=`; the page keeps the token, so you type it one time. The daemon
binds to the tailnet by default; "Reachable on" in the machine's control panel, or on the
page's settings screen, moves it to the LAN as well while it runs, no restart needed. Or skip the
typing: open the page over the tailnet first, tap the gear, and under "Get LAN address" tap
the LAN address. The link carries the token, and that address keeps it from then on. The
browser keeps a token per address, so this hand-off is the way one address learns it from
another. Add the page to the home screen and it opens without the browser's bars.

The gear on the page lists every machine with its build, where it listens, and two
buttons: update from git and restart, or restart alone. Both ask first, because both end
the turns that machine runs.

There is also an Android app, in `mobile/`. It shows the same threads, and it updates itself
from a machine of yours: run `pnpm run export` in `mobile/` on that machine first, or the
`/updates` address answers 404. *Working on it* in [docs/MOBILE.md](docs/MOBILE.md) tells how to build
the app, and [docs/DEVICE.md](docs/DEVICE.md) is the e-paper device that talks to it.

Swipe a thread row to the left to show its Archive button; the TUI can bring an archived
thread back.

The phone shows the projects and threads of every machine the TUI knows, with the same
status dots the TUI shows. The machine that serves the page gets the list from the TUI when
you start the web server there, and again whenever you add or remove a machine. A project
checked out on two machines is one row, and `+` asks which machine the new thread goes to.
On the tailnet the phone needs no token for any of them. Tap a thread to read it, follow a turn as it streams, send a message, stop a turn,
and answer an approval or a question. Tap `+` on a project to start a thread. The phone does
not dispatch runs, move threads, or update machines; the TUI does those.

An agent can put a picture or a video in the conversation itself: `covey show shot.png
--text "the sidebar after the fix"`. covey copies the file into that thread's own files and
serves it from the machine the thread runs on, so the phone shows an image inline and plays
a video where it sits. In the TUI each file is a row, and a click paints the picture over
the conversation where the terminal can — Ghostty, kitty and WezTerm speak the protocol
that does it; a video shows its first frame, because no terminal plays one. The arrow keys
then walk every picture of that conversation, and the name row counts them. Everywhere
else, and beside the preview, ctrl+click on the name opens the file in a browser. Both
routes read the bytes from the machine the thread runs on, which is what makes this work
when the daemon is somewhere else. Nothing goes to GitHub and nothing is committed;
`covey pr open --attach` is still the way to put a demo on a pull request.

## Keys

| Key | Where | Action |
|---|---|---|
| `tab` | anywhere | switch focus: sidebar ↔ composer |
| `ctrl+k` | anywhere | command palette |
| `ctrl+n` | anywhere | new thread in the current project |
| `ctrl+t` | anywhere | toggle sidebar |
| `ctrl+o` | anywhere | detail: chains folded into one `>_` sentence, every call, or every call open |
| `ctrl+b` | anywhere | background the running tool calls — the turn moves on, they report back |
| `ctrl+c` ×2 | anywhere | quit |
| `j/k` `enter` | sidebar | move, open thread / fold project / machine control panel |
| `n` | sidebar | new thread, in a worktree of its own in a repository. When the project is on more than one machine, covey asks which machine |
| `a` | sidebar | add a project: a repository (pick one, give a URL, or make a new one), the branch it works from and the machines that clone it; or a local project, a directory with no repository |
| `b` | sidebar | change the branch a project's threads start from and its pull requests target |
| `e` | sidebar | secrets: the environment a project's threads work in, or one thread's own. The agent uses them by name and never reads a value |
| `m` | sidebar | move thread to another machine |
| `r` `x` `D` | sidebar | rename, archive, delete |
| `enter` / `ctrl+j` | composer | send (a turn already running picks it up at its next tool call) / newline |
| `/` at the start | composer | commands: Claude Code's own, and covey's `/clear` — empty this conversation and keep the thread, its branch, its name if you typed one, and its place in the sidebar |
| `cmd+d` / `d` | anywhere / sidebar | show the last turn's diff; `j/k` scroll, `d` or `esc` close |
| `ctrl+k` → Revert | anywhere | restore files and conversation to before a chosen turn |
| `enter` on a machine | sidebar | control panel: update (pull, rebuild, restart), restart, default model, default mode, which fleet it is in, this client's settings |
| `enter` on a fleet | sidebar | add a machine by its tailnet address, add a project, rename the fleet |
| `ctrl+k` → Settings | anywhere | theme (eight palettes), detail, the bell — this client, not the daemon |
| `ctrl+k` → Update covey | anywhere | pull, rebuild and relaunch the client itself (and, if you want, restart the local daemon) |
| `ctrl+k` → Open issue / pull request | in a thread | open the thread's issue or pull request in the browser; a `#N` in the transcript is a hyperlink too — `cmd+click` it |
| `esc` | composer | interrupt the running turn |
| `y` `a` `n` | composer | allow / always allow / deny a pending tool approval |
| `1..9` or text | composer | answer a question from Claude |
| `cmd+←/→` `alt+←/→` | composer | caret to line start/end, or a word at a time |
| `cmd+↑↓` `cmd+j/k` | anywhere | scroll the conversation a line; add `shift` for a page (`pgup`/`pgdn` too) |
| `cmd+g` / `cmd+shift+g` | anywhere | jump to the oldest loaded line / back to the newest |
| `cmd+o` | anywhere | expand/collapse the last tool call |
| click | conversation | on a `▸` or `>_` row: fold or unfold it. On a file from `covey show`: paint it over the conversation (Ghostty, kitty, WezTerm; `COVEY_NO_GRAPHICS=1` turns it off) |
| `←` `→` | picture | walk the pictures of this conversation; `esc` closes |
| `cmd+click` | conversation | open a link: a URL, an issue or pull request `#N`, or reveal a file. `ctrl+click` on Linux — the terminal opens it, so a plain click still selects text. A terminal that knows no OSC 8 takes `alt+click` from covey instead |

The conversation is never focused — `cmd` is its modifier, so scrolling works mid-sentence.
`cmd` needs a terminal that speaks the kitty keyboard protocol (kitty, Ghostty, WezTerm,
iTerm2 ≥ 3.5); everywhere else use `pgup`/`pgdn`, the mouse wheel, and `d` in the sidebar.

## Secrets

An agent that has to call an API needs the credential, and a credential you paste into the
composer is in the transcript for ever. So covey holds the value and gives the agent the
name. Press `e` on a project and add `STRIPE_KEY`; every thread of that project then starts
with it in its environment, and the agent writes `$STRIPE_KEY` into a script or a header.
Press `e` on a thread to set one for that thread alone.

`covey env` prints the names the thread can use. No client and no command prints a value:
covey puts it in the session's environment, and takes it back out of anything the session
says, so a stray `printenv` writes `[secret]` in the transcript. It is not a
sandbox — an agent told to print a value can still print it to its own screen — but covey
does not write it down.

## Dependency policy: the 7-day rule

Recent npm supply-chain attacks were caught within days of publication. So this repo only
uses package versions that have been public for at least 7 days, enforced by pnpm itself.

- `pnpm-workspace.yaml` sets `minimumReleaseAge: 10080` (minutes). Every `pnpm add` and
  `pnpm install` resolves only versions older than that. There is no wrapper to remember.
- `allowBuilds` denies install scripts per package (`esbuild: false`, `fsevents: false`).
  pnpm 12 fails the install for any dependency with a build script that has no entry, so a
  new one has to be reviewed and added explicitly before it can run code at install time.
- `node scripts/pkg-age.mjs check` (also `pnpm run check:age`) independently audits every
  version in `pnpm-lock.yaml` against the registry's publish times. CI runs it on every push.
- `pnpm run deps:refresh` re-resolves everything to the newest compliant versions.
- pnpm itself is pinned in `package.json → packageManager` to a version older than 7 days.
  Any pnpm ≥ 10 honours that field and switches to the pinned version automatically, so no
  corepack is needed (corepack is deprecated and gone from Node 25).

The Rust client in `desktop/` follows the same rule, with one difference that matters.

- `desktop/.cargo/config.toml` sets `registry.global-min-publish-age = "7 days"` and
  `resolver.incompatible-publish-age = "deny"`. That is cargo's own equivalent of
  `minimumReleaseAge`, and it became stable in **Rust 1.100**. On an older toolchain cargo
  warns that it is ignoring both keys and resolves whatever it likes.
- So on today's stable, `node scripts/crate-age.mjs check` (also `pnpm run check:crate-age`)
  is not a second opinion — it is the only thing holding the rule for crates. It audits every
  version in `desktop/Cargo.lock`, and CI runs it on every push. A crate it cannot date counts
  as a violation, never as a pass.
- Publish dates live in `desktop/crate-publish-times.json`, because when a version was
  published never changes. So the check normally makes no network requests at all and takes
  about 30 ms, and a reviewer sees each new crate and its publish date in the diff beside the
  lockfile change that brought it in. After changing dependencies, run
  `node scripts/crate-age.mjs refresh` to add the new entries.
- `node scripts/crate-age.mjs pin` prints the `cargo update --precise` lines that move a
  young lockfile back to compliant versions.
- The desktop CI job passes `--locked` to every cargo command, so CI never resolves a version
  the audit has not seen. To enforce the rule locally today: `cargo +nightly -Zmin-publish-age build`.

Override the window with `COVEY_PKG_MIN_DAYS` for the npm audit and `COVEY_CRATE_MIN_DAYS`
for the crate audit; the pnpm and cargo settings are the source of truth.

## Layout

```
packages/protocol   wire types shared by the daemon and every client
packages/client     the MachineClient and the rules every client shares (node and browser)
packages/daemon     per-machine daemon: SQLite, Claude SDK sessions, WebSocket server, tailscale auth
packages/tui        Ink (React) terminal client
packages/cli        `covey` entrypoint: tui | daemon | machines | info | setup | update |
                    restart | stop, and the commands an agent runs inside a thread
                    (`covey pr …`, `covey timer …`; `covey help agent` lists them)
bin/covey           launcher that setup links onto your PATH; runs its own checkout,
                    waits for it, and puts the terminal back however it died
packages/web        the phone's client, served by the daemon
plugin/             the covey plugin: the /covey skill, handed to every session the daemon starts
scripts/setup.mjs   one command from a clone: install, build, link the launcher
desktop/            the experimental Rust desktop client — its own cargo workspace,
                    outside the pnpm one (issue #142)
scripts/crate-age.mjs  the 7-day rule for crates; cargo cannot hold it below Rust 1.100
docs/DESIGN.md      architecture and the reasoning behind it
docs/DESKTOP.md     why there is a second client, and how its cell grid holds a picture
docs/media/         the demo recordings this page shows, and demo-compact.gif —
                    the same recording at 70 columns, for a small tile elsewhere
```

Data lives in `~/.local/share/covey` (Linux), `~/Library/Application Support/covey` (macOS),
`%APPDATA%\covey` (Windows). Override with `COVEY_HOME` (daemon) and `COVEY_CONFIG` (TUI).
The projects live in `~/.covey/projects`: a bare clone of each repository, the worktree of
each thread beside it, and each local project under `local/`. `COVEY_PROJECTS` moves them,
and with `COVEY_HOME` set they go to `<COVEY_HOME>/projects`.
`COVEY_PORT` moves the local daemon and the client that starts it off 3790, so a throwaway
instance can run beside a real one. Stop one of them by port — `covey stop --port 3799` —
and never by a pattern over the command line: every daemon runs the same program, so a
pattern matches all of them. Each daemon writes `<COVEY_HOME>/daemon-<port>.pid` while it
runs, and takes that file away when it stops.

## Contributing and licence

covey does not accept pull requests at the moment — see [CONTRIBUTING.md](CONTRIBUTING.md).
Bug reports and ideas are welcome as issues. For a vulnerability, do not open an issue —
follow [SECURITY.md](SECURITY.md) instead.

MIT licensed. See [LICENSE](LICENSE).
