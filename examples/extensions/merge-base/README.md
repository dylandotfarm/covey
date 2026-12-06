# merge-base: a sample extension

This extension is an example. It is **off**: covey does not run it until you copy it to your machine and a person approves it.

It has one rule. When the base branch moves and a pull request is behind it, covey sends the author a `pr.checks` event with the block `behind`. Without this rule, that is a whole agent turn for three git commands. With it, a command merges the base into the branch, covey pushes the branch, and no turn goes. A note in the thread says what happened.

The command asks the decision model first, with `covey decide`. It merges only when the model answers `do` and the answer is sure. Any other answer, and any failure, lets the turn go as before.

## What it needs

- `node` and `git` on the `PATH` of the daemon.
- `covey` on the `PATH` of the daemon, or `COVEY_BIN` set to the `covey` program. The command calls `covey decide`.
- A decision model on the machine. Ask the covey chat to set one up, for example: "set up the decision model with the provider typesafe, the base URL https://api.typesafe.ai, the model jev-latest and the secret JEV_API_KEY". The key is a machine secret or a secret of the project.

## Switch it on

Copy the directory to the extensions directory of the machine that holds the threads. The default is `~/.covey/extensions/`, or `$COVEY_HOME/extensions/` when `COVEY_HOME` is set.

```
cp -r examples/extensions/merge-base ~/.covey/extensions/
```

Then ask the covey chat: "save the extension merge-base for this project and ask me to approve it". The chat runs these two commands, and the second asks you:

```
covey admin extension save merge-base --project <project>
covey admin extension approve merge-base
```

`covey admin extension disable merge-base` switches it off again. The files and the approval stay.

## What it does, step by step

1. Covey reads the rule `behind.merge`. The rule matches a `pr.checks` event of the author with the block `behind`.
2. Covey starts the command only when the thread is idle, and holds the thread while the command runs. A message you send meanwhile waits and goes after it.
3. The command checks that the worktree is on the thread's branch and has no change that is not committed.
4. It fetches the base, and asks `git merge-tree` whether the merge is clean. A merge that would conflict is the agent's work, so the command stops there.
5. It asks the decision model `do` or `wake`, with the facts it read: the commits behind and ahead, and the files that changed on each side.
6. On a sure `do`, it merges and prints `{"handled": true, "push": true, "note": "…"}`.
7. Covey pushes the thread's own branch. When the push fails, covey undoes the merge with `git reset --keep`, and the turn goes.

## The rules this sample keeps

- The command never pushes. Covey pushes the thread's branch and nothing else: never the base branch, never with `--force`.
- The command never merges a pull request. The merge is a git merge of the base into the branch. A merge of the pull request is still covey's own `merge` action.
- The model chooses no command. It answers `do` or `wake`.
- A decision subtracts and never adds. The command can only stop a turn. When it is not sure, covey does what it did before.

Change a file and the approval stops: covey suspends the extension and names the file. Save again and approve again.
