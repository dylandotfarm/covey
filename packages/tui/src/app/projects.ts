/**
 * The acts on a project: add one, put a machine in its pool, make a local
 * project a repository, change its base, and start or move a thread in it.
 */
import { type PickOption, fleetMachines, machineLabel, machineProjects, groupOfProject, type SidebarRow, machineFleet } from "../store.js";
import { branchOptions, DEFAULT_BASE, repoOptions } from "../repos.js";
import { localProjectError, localProjectId, type Project } from "@covey/protocol";
import { projectPool } from "@covey/client";
import type { AppCtx } from "./model.js";
import { contextFleet } from "./fleets.js";

/**
 * A row per saved machine for a pool pick: name, state, and where the clone
 * goes. Read from the store, not from this render's `state`: the pick
 * opens after a network wait, and a machine may have connected meanwhile.
 */
export function machineOptions(app: AppCtx, except: string[] = [], fleet?: string, owes = "clones when it answers"): PickOption[] {
  const { store } = app;
  const live = store.getState();
  // A clone goes to the machines of one fleet. Offering the rest would make
  // the reader the only thing keeping work off the machine at home.
  const inFleet = fleet === undefined ? null : new Set(fleetMachines(live, fleet));
  return live.order.filter((k) => !except.includes(k) && (!inFleet || inFleet.has(k))).map((k) => {
    const m = live.machines.get(k)!;
    const hint = m.conn === "connected" ? (m.info?.projectsDir ?? m.info?.os ?? "") : m.conn === "offline" ? `offline · ${owes}` : m.conn;
    return { id: k, label: machineLabel(live, k), hint };
  });
}

/**
 * New project: the repository, then the machines that hold it. The pick
 * offers every machine *of the fleet*, connected or not. An offline machine
 * clones when it next answers. The connected ones start marked, because a
 * pool is usually the whole of its fleet.
 */
/** The last step of a new project: which machines of `fleet` clone `url`. */
export function chooseMachines(app: AppCtx, url: string, fleet: string, baseBranch?: string) {
  const { openPickMany, store } = app;
  const live = store.getState();
  const keys = fleetMachines(live, fleet);
  const connected = keys.filter((k) => live.machines.get(k)?.conn === "connected");
  const from = baseBranch ? ` from ${baseBranch}` : "";
  openPickMany(`Clone ${url}${from} on which machines?`, machineOptions(app, [], fleet), connected, (ids) => {
    store.setOverlay(null);
    if (ids.length === 0) { store.notify("no machine picked; nothing cloned", "error"); return; }
    void store.createProjectOn(ids, url, undefined, baseBranch);
  });
}

/**
 * The branch a new project works from: the remote's default branch, or one
 * of its others. Every thread then branches from it, and every pull request
 * targets it, so a feature branch can be built over many threads. The pick
 * stays open while `git ls-remote` runs on `asker`; a remote that cannot be
 * read goes straight to the machines with the default branch as the base.
 */
export function chooseBranch(app: AppCtx, url: string, asker: string | null, fleet: string) {
  const { openPick, store } = app;
  openPick(`Base branch of ${url}`, [{ id: "wait", label: "reading its branches…", hint: "" }], (id) => { if (id === "wait") chooseMachines(app, url, fleet); });
  const opened = store.getState().overlay;
  void store.listBranches(url, asker).then((r) => {
    if (store.getState().overlay !== opened) return;
    if (r.error) { store.notify(r.error, "error"); chooseMachines(app, url, fleet); return; }
    openPick(`Base branch of ${url}`, branchOptions(r), (id) => chooseMachines(app, url, fleet, id === DEFAULT_BASE ? undefined : id));
  });
}

/**
 * A local project: a name, then the machines that make a directory for it.
 *
 * There is no repository to read, so this is the whole flow — two steps
 * where a clone has three. The name is the project's identity as well as
 * its title, which is why the same name on two machines is one row; the
 * reader may rename the row afterwards with `r`, and the identity stays.
 */
export function localProject(app: AppCtx, fleet: string) {
  const { openInput, openPickMany, store } = app;
  return openInput("Local project name", (v) => {
  const title = v.trim();
  if (!title) { store.setOverlay(null); return; }
  // The same sentence the daemon would answer with, said before anything is
  // sent, so nothing is made and the reader types again here rather than
  // reading an error from a machine. The field is empty when they do:
  // `handleInputKey` clears the filter after every submit, as it does for
  // every other prompt, and re-seeding it from here loses to that setter.
  const bad = localProjectError(title);
  if (bad) { store.notify(bad, "error"); return; }
  const live = store.getState();
  const keys = fleetMachines(live, fleet);
  const connected = keys.filter((k) => live.machines.get(k)?.conn === "connected");
  openPickMany(`Make ${title} on which machines?`, machineOptions(app, [], fleet, "makes it when it answers"), connected, (ids) => {
    store.setOverlay(null);
    if (ids.length === 0) { store.notify("no machine picked; nothing made", "error"); return; }
    void store.createLocalProjectOn(ids, localProjectId(title), title);
  });
}, "", "notes, errands, home automation…");
}

/** A repository by URL, for one `gh` cannot list: another host, or no `gh`. */
export function askUrl(app: AppCtx, fleet: string) {
  const { openInput, store } = app;
  return openInput("Repository to clone", (v) => {
  const url = v.trim();
  if (!url) { store.setOverlay(null); return; }
  chooseBranch(app, url, null, fleet);
}, "", "git@github.com:org/repo.git or https://…");
}

/**
 * A new repository on GitHub: its name, then private or public. `gh` on
 * `asker` makes it, and the clone goes to the machines picked next.
 */
export function newRepo(app: AppCtx, asker: string, fleet: string) {
  const { openInput, openPick, state, store } = app;
  return openInput("New repository: name, or owner/name", (name) => {
  const n = name.trim();
  if (!n) { store.setOverlay(null); return; }
  openPick(`Make ${n}`, [
    { id: "private", label: "Private", hint: "only you and those you invite" },
    { id: "public", label: "Public", hint: "anyone can read it" },
  ], (vis) => {
    store.setOverlay(null);
    store.notify(`covey makes ${n} on GitHub through ${machineLabel(state, asker)}…`);
    void store.createRepo(asker, { name: n, visibility: vis === "public" ? "public" : "private" }).then((made) => {
      if (!made) return;
      store.notify(`made ${made.nameWithOwner}`, "success");
      chooseMachines(app, made.cloneUrl, fleet);
    });
  });
}, "", "my-repo, or acme/my-repo");
}

/**
 * New project. The pick opens at once with its three fixed rows, and the
 * repositories the user can reach join it when the first machine with a
 * logged-in `gh` answers, newest push first. The reader filters the list by
 * what they type. The three fixed rows make a new repository, take a URL
 * for one `gh` cannot list, or make a project with no repository at all.
 *
 * Without a `gh` to ask, the pick still opens: a local project is not read
 * from any remote, so it is offered on a machine with no `gh` login and on
 * one with no route to GitHub. Only the repository list and the row that
 * makes a repository need one.
 *
 * The pick is open for the whole wait, so no key falls through to the
 * sidebar, and an answer that arrives after the reader left the pick is
 * dropped rather than painted over whatever they opened next.
 */
export function addProject(app: AppCtx, fleet = contextFleet(app)) {
  const { openPick, state, store } = app;
  const keys = fleetMachines(state, fleet);
  if (keys.length === 0) { store.notify("add a machine first", "error"); return; }
  const local: PickOption = { id: "local", label: "Local project…", hint: "no repository · a place to chat and automate" };
  // A clone URL always has a `:` or a `/`, so it can never read as a fixed row's id.
  const onPick = (id: string, asker: string | null) => {
    if (id === "new") return asker ? newRepo(app, asker, fleet) : askUrl(app, fleet);
    if (id === "url") return askUrl(app, fleet);
    if (id === "local") return localProject(app, fleet);
    chooseBranch(app, id, asker, fleet);
  };
  const title = store.fleets().length > 1 ? `Project for ${fleet}` : "New project";
  // The repositories come from a machine *of this fleet*, never from the
  // computer the client runs on and never from another fleet's machine. A
  // `gh` logged in at work lists the work repositories, and that is the
  // whole point of keeping the two apart.
  if (store.ghMachines(fleet).length === 0) {
    return openPick(title, [{ id: "url", label: "A URL…", hint: "any host" }, local], (id) => onPick(id, null));
  }
  const fixed: PickOption[] = [
    { id: "new", label: "New repository…", hint: "gh repo create" },
    { id: "url", label: "A URL…", hint: "any host" },
    local,
  ];
  openPick(title, [...fixed, { id: "wait", label: "reading your repositories…", hint: "" }], (id) => onPick(id === "wait" ? "url" : id, null));
  const opened = store.getState().overlay;
  void store.listRepos(fleet).then(({ repos, error, machine }) => {
    if (store.getState().overlay !== opened) return;
    if (error) store.notify(error, "error");
    // A `gh` that could not list the repositories cannot make one either
    // (#325), so the row says so and enter says what to do first.
    const rows = error ? fixed.map((o) => (o.id === "new" ? { ...o, hint: "gh did not answer · enter says why" } : o)) : [...fixed, ...repoOptions(repos)];
    store.setOverlay({ kind: "pick", title, options: rows, onPick: (id) => {
      if (id === "new" && error) { store.notify(ghFirst(app, machine), "error"); return; }
      onPick(id, machine);
    } });
  });
}

/** What to do before covey can make a repository: the last words name the command. */
function ghFirst(app: AppCtx, machine: string | null): string {
  const where = machine ? ` on ${machineLabel(app.state, machine)}` : "";
  return `gh could not list your repositories${where}, so covey cannot make one. When gh is logged out, type !gh auth login in a thread${where}.`;
}

/** Add a machine to a project's pool: clone the repository there. */
export function addToPool(app: AppCtx) {
  const { openPickMany, projectCtx, state, store } = app;
  const at = projectCtx();
  const g = at.machine && at.projectId ? groupOfProject(state, at.machine, at.projectId) : null;
  // A local project goes to another machine as a directory of the same
  // name: the name is the identity, so the row the reader is on stays one
  // row with the new machine inside it.
  const localId = g?.members.map((x) => x.project.localId).find(Boolean);
  if (g && localId) {
    const inPool = [...g.members.map((x) => x.machine), ...store.pendingLocalFor(localId)];
    const options = machineOptions(app, inPool, g.fleet, "makes it when it answers");
    if (options.length === 0) { store.notify(`every machine in ${g.fleet} already has this project`); return; }
    return openPickMany(`Add ${g.title} to which machines?`, options, [], (ids) => {
      store.setOverlay(null);
      if (ids.length) void store.createLocalProjectOn(ids, localId, g.title);
    });
  }
  const url = g?.members.map((x) => x.project.remoteUrl).find(Boolean);
  if (!g || !url) { store.notify("select a project that covey cloned from a URL", "error"); return; }
  // The new clone works from the branch the pool does, so the pool agrees.
  const baseBranch = g.members.map((x) => x.project.baseBranch).find(Boolean);
  // Machines that hold a clone of it on this base, and machines that will
  // once they answer. A machine with only a checkout from before is
  // offered: the clone goes in beside it. So is a machine that holds the
  // repository on another base — that is another project.
  const inPool = [...g.members.filter((x) => x.project.kind === "clone").map((x) => x.machine), ...store.pendingFor(url, baseBranch)];
  const options = machineOptions(app, inPool, g.fleet);
  if (options.length === 0) { store.notify(`every machine in ${g.fleet} already has this project`); return; }
  openPickMany(`Add ${g.title} to which machines?`, options, [], (ids) => {
    store.setOverlay(null);
    if (ids.length) void store.createProjectOn(ids, url, g.title, baseBranch);
  });
}

/**
 * Turn a local project into a repository project, so the loop applies to
 * it: a worktree and a branch per thread, a pull request, the watch and the
 * automated review (`project.makeGit`).
 *
 * Three steps, and the middle one is skipped in the ordinary case. Which
 * machine's directory becomes the repository — asked only when the pool has
 * more than one, because the machines hold different files and covey must
 * not pick for the reader. Then the repository: a new one through `gh`, or
 * a URL for an **empty** repository the reader made themselves. Then the
 * daemons do the rest.
 */
export function makeGit(app: AppCtx, row: SidebarRow) {
  const { openInput, openPick, state, store } = app;
  const pool = (row.pool ?? []).filter((x) => x.project.kind === "local");
  const title = row.project!.title;
  if (pool.length === 0) { store.notify(`${title} is already a repository project`); return; }
  // A machine that is away cannot push and cannot clone, and the upgrade
  // moves the threads of every machine at once — so this is the one act on
  // a project that wants the pool connected rather than owing the work.
  const live = store.getState();
  const away = pool.filter((x) => live.machines.get(x.machine)?.conn !== "connected");
  if (away.length) { store.notify(`${machineLabel(state, away[0]!.machine)} is not connected; every machine of the project has to answer to upgrade it`, "error"); return; }

  const go = (pusher: string, url: string) => void store.makeProjectGit(pool, pusher, url);
  // The repository, once the machine is settled. `empty: true`: the
  // project's own directory is the first commit, so a README would be a
  // commit covey would have to reconcile the push with.
  const chooseRepo = (pusher: string) => {
    const askRepoUrl = () => openInput(`Empty repository for ${title}`, (v) => {
      const url = v.trim();
      store.setOverlay(null);
      if (url) go(pusher, url);
    }, "", "git@github.com:org/repo.git — with no commits yet");
    if (store.ghMachines(contextFleet(app)).length === 0) return askRepoUrl();
    openPick(`Repository for ${title}`, [
      { id: "new", label: "New repository…", hint: "gh repo create, with no README" },
      { id: "url", label: "An empty repository by URL…", hint: "any host" },
    ], (id) => {
      if (id === "url") return askRepoUrl();
      openInput("New repository: name, or owner/name", (name) => {
        const n = name.trim();
        if (!n) { store.setOverlay(null); return; }
        openPick(`Make ${n}`, [
          { id: "private", label: "Private", hint: "only you and those you invite" },
          { id: "public", label: "Public", hint: "anyone can read it" },
        ], (vis) => {
          store.setOverlay(null);
          store.notify(`covey makes ${n} on GitHub…`);
          void store.createRepo(pusher, { name: n, visibility: vis === "public" ? "public" : "private", empty: true }).then((made) => {
            if (!made) return;
            store.notify(`made ${made.nameWithOwner}`, "success");
            go(pusher, made.cloneUrl);
          });
        });
      }, title, "my-repo, or acme/my-repo");
    });
  };

  // The warning before the step it applies to, and the machines each name
  // what they hold, because this is the one choice the reader cannot undo:
  // the directory that goes up becomes the history everybody else clones.
  openPick(`Make ${title} a git repository?`, [
    { id: "no", label: "Cancel" },
    { id: "yes", label: "Yes — commit its files and push them to a repository", hint: pool.length > 1 ? "one machine's files become the first commit" : row.project!.workspaceRoot },
  ], (id) => {
    if (id === "no") { store.setOverlay(null); return; }
    if (pool.length === 1) return chooseRepo(pool[0]!.machine);
    openPick(`Whose ${title} becomes the repository?`, pool.map((x) => ({
      id: x.machine,
      label: machineLabel(state, x.machine),
      hint: x.project.workspaceRoot,
    })), (mk) => chooseRepo(mk));
  });
}

/**
 * Change the branch a project works from. The branches come from the
 * remote, read on the first machine of the pool that is connected, and
 * the pick marks the base the project has now.
 */
export function changeBase(app: AppCtx, row: SidebarRow) {
  const { openPick, store } = app;
  const pool = row.pool ?? [];
  // Say which of the two it is. "Select a project covey cloned" about a
  // project the reader just made reads as covey losing the row.
  if (pool.some((x) => x.project.kind === "local")) { store.notify(`${row.project!.title} is a local project: it has no repository, so it has no base branch`); return; }
  const url = pool.map((x) => x.project.remoteUrl).find(Boolean);
  if (!url) { store.notify("select a project that covey cloned from a URL", "error"); return; }
  const current = pool.map((x) => x.project.baseBranch).find(Boolean) ?? null;
  const live = store.getState();
  const asker = pool.map((x) => x.machine).find((k) => live.machines.get(k)?.conn === "connected") ?? null;
  openPick(`Base branch of ${row.project!.title}`, [{ id: "wait", label: "reading its branches…", hint: "" }], () => {});
  const opened = store.getState().overlay;
  void store.listBranches(url, asker).then((r) => {
    if (store.getState().overlay !== opened) return;
    if (r.error) { store.notify(r.error, "error"); store.setOverlay(null); return; }
    openPick(`Base branch of ${row.project!.title}`, branchOptions(r, current), (id) => {
      store.setOverlay(null);
      const next = id === DEFAULT_BASE ? null : id;
      if (next !== current) void store.setProjectBase(pool, next);
    });
  });
}

export function project(app: AppCtx, machine?: string, projectId?: string) {
  const { state } = app;
  return machine && projectId ? state.machines.get(machine)?.projects.get(projectId) : undefined;
}

/**
 * New thread: its own worktree, branched from the remote's default branch,
 * on a machine of the project's pool. A thread of a local project takes the
 * same route and works in the project's own directory instead. One
 * connected machine needs no question; more than one asks, with the machine
 * that has the most room first, which is the rule a run places by.
 */
export async function newThread(app: AppCtx, machine = app.contextMachine, projectId = app.contextProject) {
  const { openPick, state, store } = app;
  if (!machine || !projectId) { store.notify("select a project first", "error"); return; }
  const p = project(app, machine, projectId);
  const pool = p ? projectPool(p) : null;
  // A project with neither a remote nor a local name is on one machine
  // only; a pooled one is ranked the way a run's tasks are placed, fastest
  // with room first. A project of the same repository on another base
  // branch is another pool: a thread must start from the base its own
  // project names.
  if (!pool) {
    if (state.machines.get(machine)?.conn !== "connected") { store.notify("that machine is not connected", "error"); return; }
    await store.createThread(machine, projectId);
    return;
  }
  // Inside the fleet of the machine whose project this is. A thread and a
  // run land by one rule, and the pool is a repository and a base — never a
  // fleet — so without this the most ordinary act in covey is the one that
  // crosses the line the rest of this guards.
  const ready = store.rankedPool(pool, machineFleet(state, machine)).filter((m) => m.projectId !== null);
  if (ready.length === 0) { store.notify("no connected machine in this fleet has this project", "error"); return; }
  if (ready.length === 1) { await store.createThread(ready[0]!.key, ready[0]!.projectId!); return; }
  const load = store.machineLoad();
  openPick("New thread on which machine?", ready.map((m) => {
    const free = Math.max(0, m.concurrency - (load.get(m.machineId) ?? 0));
    return { id: m.key, label: machineLabel(state, m.key), hint: `${free} free · ${m.os}` };
  }), (mk) => {
    store.setOverlay(null);
    const m = ready.find((y) => y.key === mk)!;
    void store.createThread(m.key, m.projectId!);
  });
}

export function moveThread(app: AppCtx) {
  const { currentRow, openPick, state, store } = app;
  const sel = currentRow?.kind === "thread" ? { machine: currentRow.machine, threadId: currentRow.thread!.id } : state.selected;
  if (!sel) return;
  const srcThread = state.machines.get(sel.machine)?.threads.get(sel.threadId);
  const srcProject = srcThread && state.machines.get(sel.machine)?.projects.get(srcThread.projectId);
  // Every connected machine, across fleets, and that is deliberate: covey
  // never *chooses* a machine across the line, but a move is the reader
  // naming one, together with the project it lands in. It is also how a
  // machine is retired — its threads have to be able to go somewhere.
  const targets = state.order.filter((k) => k !== sel.machine && state.machines.get(k)?.conn === "connected");
  if (targets.length === 0) { store.notify("no other connected machine to move to", "error"); return; }
  openPick("Move thread to machine", targets.map((k) => ({ id: k, label: state.machines.get(k)!.info!.name, hint: state.machines.get(k)!.info!.os })), (mk) => {
    const m = state.machines.get(mk)!;
    // Never the covey chat's own project: the chat moves on its own route.
    const projects = machineProjects(m);
    // The destination pool first: the same repository on the same base, so
    // the thread keeps the branch it started from. A project of the same
    // repository on another base comes next, with that base named, because
    // a move there changes what the thread's pull request targets.
    const srcPool = srcProject ? projectPool(srcProject) : null;
    const same = srcPool ? projects.filter((p) => projectPool(p) === srcPool) : [];
    const kin = srcProject?.repositoryIdentity ? projects.filter((p) => !same.includes(p) && p.repositoryIdentity === srcProject.repositoryIdentity) : [];
    // A project the reader put away is still a destination — they may be
    // naming exactly that one — but the row says so, the way `kin` names the
    // base it works from. A move is the second door into a project and the
    // only one where the reader cannot otherwise see the state they are
    // choosing: without this the thread lands inside a furled section, and
    // the section's dot lights only for work that is running or waiting, so
    // an idle thread goes off the screen with nothing said.
    const hintFor = (p: Project, hint: string) => p.archivedAt ? (hint ? `archived · ${hint}` : "archived") : hint;
    const opts: PickOption[] = [
      ...same.map((p) => ({ id: `p:${p.id}`, label: p.title, hint: hintFor(p, "same repo ✓") })),
      ...kin.map((p) => ({ id: `p:${p.id}`, label: p.title, hint: hintFor(p, `same repo · from ${p.baseBranch ?? "the default branch"}`) })),
      ...projects.filter((p) => !same.includes(p) && !kin.includes(p)).map((p) => ({ id: `p:${p.id}`, label: p.title, hint: hintFor(p, p.workspaceRoot) })),
      ...(same.length === 0 && srcProject?.repositoryIdentity ? [{ id: "clone", label: `Clone ${srcProject.repositoryIdentity} there`, hint: m.info?.projectsDir ?? "" }] : []),
      // A local project has nothing to clone, so the destination makes the
      // directory. The id is the same: the daemon reads the export and
      // knows which of the two it is.
      ...(same.length === 0 && srcProject?.kind === "local" ? [{ id: "clone", label: `Make ${srcProject.title} there`, hint: m.info?.projectsDir ?? "" }] : []),
    ];
    openPick(`Destination project on ${m.info!.name}`, opts, (pid) => {
      store.setOverlay(null);
      if (pid === "clone") { void store.moveThread(sel, { machine: mk }); return; }
      const projectId = pid.slice(2);
      void (async () => {
        // The same rule `n` keeps on the project row: covey never puts work
        // inside a fold the reader is not in. Awaited rather than fired off
        // beside the move, so the notice the reader is left with is the
        // move's own answer and not the unarchive's.
        const g = groupOfProject(state, mk, projectId);
        if (g?.archived) await store.archiveProject(g.members, false);
        await store.moveThread(sel, { machine: mk, projectId });
      })();
    });
  });
}

export function runningTurns(app: AppCtx, machineKey: string) {
  const { state } = app;
  return [...(state.machines.get(machineKey)?.threads.values() ?? [])].filter((t) => t.status === "running" || t.status === "starting").length;
}
