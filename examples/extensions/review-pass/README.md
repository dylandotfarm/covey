# review-pass: a sample extension

This extension is an example. It is **off**: covey does not run it until you copy it to your machine and a person approves it.

It has one rule. When the author of a pull request pushes, covey wakes the reviewer to read the change again, and the reviewer spends a round of its budget on it. A push that leaves the diff of the pull request as it was is not a new change to read. The usual one is a merge of the base into the branch. With this rule, a command compares the diff before and after the push. When the two diffs are equal byte for byte and the decision model agrees, no turn goes to the reviewer. A note in the thread says what happened.

## What it needs

- `node` and `git` on the `PATH` of the daemon.
- `covey` on the `PATH` of the daemon, or `COVEY_BIN` set to the `covey` program. The command calls `covey decide`.
- A decision model on the machine. Ask the covey chat to set one up, for example: "set up the decision model with the provider typesafe, the base URL https://api.typesafe.ai, the model jev-latest and the secret JEV_API_KEY".

## Switch it on

Copy the directory to the extensions directory of the machine that holds the threads. The default is `~/.covey/extensions/`, or `$COVEY_HOME/extensions/` when `COVEY_HOME` is set.

```
cp -r examples/extensions/review-pass ~/.covey/extensions/
```

Then ask the covey chat: "save the extension review-pass for this project and ask me to approve it". The chat runs these two commands, and the second asks you:

```
covey admin extension save review-pass --project <project>
covey admin extension approve review-pass
```

`covey admin extension disable review-pass` switches it off again.

## The rules this sample keeps

- The command reads the diff, not the model. The model is asked only when the two diffs are equal, byte for byte. A diff that differs in any byte wakes the reviewer with no question.
- The command only reads. It fetches two branches and runs two `git diff` commands. It writes, merges and pushes nothing.
- Any doubt wakes the reviewer: a commit that is not in the repository (a force push), a fetch that fails, and a model that is not sure.
- A decision subtracts and never adds. The command can only stop a turn. When it is not sure, covey does what it did before.

The rule runs in the reviewer's worktree (`"worktree": true`) because it reads that repository. Covey starts it only when the reviewer is idle, and holds the reviewer while it runs.

Change a file and the approval stops: covey suspends the extension and names the file. Save again and approve again.
