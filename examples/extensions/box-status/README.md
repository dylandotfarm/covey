# box-status: a sample extension

This extension is an example. It is **off**: covey does not run it until you copy it to your machine and a person approves it.

It adds one panel, "Box status", to the top of the sidebar. The panel shows the host, the time, the days since the last start, the load, the disk, the memory, one status row in each of the four tones (`ok`, `warn`, `error`, `idle`), a long text row, and a link row. It also shows an action link and a reference form. It works on Linux and macOS and needs only `node` on the `PATH`.

## Switch it on

Copy the directory to the extensions directory of the machine that should run it. The default is `~/.covey/extensions/`, or `$COVEY_HOME/extensions/` when `COVEY_HOME` is set.

```
cp -r examples/extensions/box-status ~/.covey/extensions/
```

Then ask the covey chat: "save the extension box-status for all of covey and ask me to approve it". The chat runs these two commands, and the second asks you:

```
covey admin extension save box-status --covey
covey admin extension approve box-status
```

The panel appears after the next run, in a few seconds.

## Switch it off, and on again

```
covey admin extension disable box-status
covey admin extension enable box-status
```

`disable` keeps the files and the approval, and the panel stops. The panel stays in the sidebar with its last rows, and it says that the extension is switched off. `enable` asks you, and brings it back at the same hash. `covey admin extension remove box-status` deletes it.

## Try the failure view

Create the file `covey-box-status-fail` in the temporary directory of the machine (`/tmp` on Linux, `$TMPDIR` on macOS), for example `!touch /tmp/covey-box-status-fail`. At the next run the panel shows the reason and the last good rows. Remove the file to recover.

## Try the action link and the reference form

The manifest holds one action, `box-load`, and one reference form, `BOX-`. Ask the agent in any thread: "Offer me the box-load action as a link, and mention BOX-12." The reply holds `[Show the load](covey:run/box-load)` and the word `BOX-12`.

- `BOX-12` is a link to `https://example.com/boxes/BOX-12`. A click opens it, as for any link.
- `Show the load` is an action link. Alt+click in the terminal, or click or tap on the page or in the phone app. Covey asks first. If you say yes, it runs `load.mjs` and writes the last line of the output to the thread as a note.

The link never runs on its own. The reply names only the id `box-load`, and the manifest names the command. Change the address in `references` to your own, for example a ticket tracker.

## Read it before you write your own

A panel is a command in the manifest that prints `{"title": "…", "rows": [...]}`. These are the rules that this sample shows:

- The manifest names the panel: `id`, `title`, `place`, `run`, `every`, `timeout`. `run` is an argument list and never a shell. An argument that starts `./` names a file of the extension.
- The command prints JSON on stdout and nothing else. A non-zero exit is a failure, and the first line of stderr is the reason.
- A row has a `kind` (`text`, `meter`, `status`, `link`) and only the fields of that kind. One wrong row refuses the whole answer, and covey names it.
- Print data and never markup. No code of the extension runs in a client. Each string is one line of plain text: a newline, a tab or an escape refuses the answer.
- A reference form is `prefix`, `then` (`digits`) and `url` with `{n}`. An action is `id`, `label`, `run` and `timeout`, and takes no arguments in this version.
- Use no path of one machine. This sample uses `os.tmpdir()` and `os.homedir()`.

Change a file and the approval stops: covey suspends the extension and names the file. Save again and approve again.
