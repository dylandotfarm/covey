import React from "react";
import { Box, Text } from "ink";
import { archiveKey, fleetMachines, machineProjects, fleetRowKey, machinesKey, poolMachines, projectsArchiveKey, runKey, threadGroupKey, type AppState, type SidebarRow } from "../store.js";
import { DEFAULT_FLEET } from "@covey/client";
import type { SidebarCell } from "../sidebar.js";
import { T, connColor, connDot, statusColor } from "../theme.js";
import { relTime, truncate } from "../lines.js";
import { padTo } from "../width.js";
import { hyperlinksEnabled, osc8, webUrl } from "../links.js";
import { runMemberStateLabel, runState, tallyRun, threadOnLimit, threadOnTimer, threadReviewing, threadShownStatus, type Thread } from "@covey/protocol";
import { buildSkew } from "../build.js";
import { PanelRows } from "./PanelRows.js";
import type { PanelCell } from "../panelRows.js";

const HYPERLINKS = hyperlinksEnabled();

export function Sidebar({ state, rows, cells, cursor, width, focused, panel }: { state: AppState; rows: SidebarRow[]; cells: SidebarCell[]; cursor: number; width: number; focused: boolean; panel: PanelCell[] }) {
  const inner = width - 1;
  return (
    /* `flexShrink={0}`: the sidebar is a rail of a fixed width, and the pane
       beside it takes what is left. Without this the two shrink together
       whenever their natural widths overrun the terminal — which the pane's now
       always does, its width being the width of its content. */
    <Box flexDirection="column" width={width} flexShrink={0} borderStyle="single" borderRight borderTop={false} borderBottom={false} borderLeft={false} borderColor={T.border}>
      {/* The covey title row (#247): rows[0], painted here so it never
          scrolls away. Selecting it opens the covey chat. */}
      <Box paddingX={1} height={1} backgroundColor={rows[0]?.kind === "chat" && cursor === 0 && focused ? T.selection : undefined}>
        <ChatMark row={rows[0]} state={state} />
        <Text color={rows[0] && isActive(state, rows[0]) ? T.accent : T.text} bold>covey</Text>
        {/* A client goes stale while it runs and cannot feel it, so the one
            place the reader always looks says so. */}
        {state.clientStale
          ? <Text color={T.warning}>  ⚠ newer build on disk</Text>
          : <Text color={T.subtle}>  {truncate(headerCount(rows, state), headerRoom(width))}</Text>}
      </Box>
      {/* The panels of an extension (#249): rows covey checked, painted at the top. `panel.length` rows are taken off the list's window, and the mouse hit test starts below them. */}
      {panel.length > 0 && <PanelRows cells={panel} width={inner} />}
      {/* Painted from `cells`, not from `rows`: the blank lines above the
          projects and the scroll window have to be identical to what App uses
          to work out which row a click landed on. */}
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {cells.map((c, i) => c.kind === "blank"
          ? <Box key={`b${i}`} height={1} />
          : <Row key={rows[c.index]!.key} row={rows[c.index]!} state={state} selected={c.index === cursor && focused} active={isActive(state, rows[c.index]!)} width={inner} />)}
      </Box>
      <Box paddingX={1} height={1}>
        <Text color={T.faint}>{focused ? "? help" : "tab focus"}</Text>
      </Box>
    </Box>
  );
}

/**
 * How many columns the count beside "covey" may take: the border takes one,
 * the padding two, the word five, and the gap before the count two.
 *
 * One column over and Ink pays for it by shrinking a cell — and the cell it
 * takes is the one holding "covey", so the header reads "cove". This row has
 * the title bar's problem in miniature, and it is measured for the same
 * reason.
 */
function headerRoom(width: number): number { return width - 10; }

/**
 * "3 projects · 2 machines": what the tree holds, at a glance. Read off the
 * rows, which already hold one project row per group.
 *
 * With more than one fleet each fleet row says the same of itself, so the
 * header leads with how many there are — the one number no row below it
 * carries.
 */
function headerCount(rows: SidebarRow[], state: AppState): string {
  let p = 0, f = 0;
  // Archived projects are not counted. The number says how long the list the
  // reader reads is, and archiving is how they made it shorter.
  for (const r of rows) { if (r.kind === "project" && !r.archived) p++; else if (r.kind === "fleet") f++; }
  const m = state.order.length;
  const machines = `${m} machine${m === 1 ? "" : "s"}`;
  // With fleets, the projects are counted on every fleet row already, and
  // three counts do not fit the row. The number of fleets is the one nothing
  // below says, so it takes the place of the one every row below repeats.
  if (f > 1) return `${f} fleets · ${machines}`;
  return `${p} project${p === 1 ? "" : "s"} · ${machines}`;
}

/**
 * The mark on a thread a program started (#49). It is in Geometric Shapes,
 * the same block as the `◼` a run member row already paints, so it survives a
 * terminal with a narrow font as the rest of the sidebar does.
 */
export const AGENT_MARK = "◇";

/**
 * A thread whose change is under automated review.
 *
 * The reviewers are hidden, so without this a thread with a pull request open
 * sits still for minutes with nothing on screen to say why, and reads as
 * stalled. A glyph and not a colour, for the reason `AGENT_MARK` is one: covey
 * runs over ssh, in tmux, and on terminals with a narrow palette.
 *
 * It goes in the status cell, with the `●`, the `✓` and the `✗`, because that
 * cell is where a reader looks to see what a thread is doing.
 */
export const REVIEW_MARK = "⊙";

/**
 * A thread waiting on a timer it set itself.
 *
 * The row is dimmed as well, which says *that* the thread is asleep; this says
 * *why*, and the difference matters because the other reason a row is dim is
 * that it is archived. Geometric Shapes again, like `AGENT_MARK` and
 * `REVIEW_MARK`: one column wide on a narrow font, and readable where the
 * palette is not.
 */
export const TIMER_MARK = "◷";

/**
 * The mark on a thread held on the plan's usage limit (#232).
 *
 * A gauge that is full, which is what the account is. It is its own glyph and
 * not `TIMER_MARK`, because the two waits need different things of a reader:
 * a timer is the thread's own doing and will be over in minutes, and this one
 * is the account's and may run until Friday. Geometric Shapes again, for
 * `TIMER_MARK`'s reason.
 */
export const LIMIT_MARK = "◍";

/**
 * The one glyph on the left of a thread row, and its colour.
 *
 * The cell holds one glyph and is two columns wide on every row, so that every
 * thread title starts in the same column. The order is therefore the order of
 * what the reader has to act on: a turn that failed, the thread's own work or
 * an approval it has not seen, covey's automated review, a timer the thread set
 * on itself, a turn that finished, the pin.
 *
 * The review used to sit past the title, at the right edge of the row. That is
 * not where a reader looks to see what a thread is doing — every other mark of
 * that is this cell. And it comes before the `✓`, because the two can never
 * both be true: the `✓` says the thread is the reader's again, to settle, to
 * ask more of, or to leave, and a thread covey is still reviewing is none of
 * those. The count of the reviewers did not come across with the mark; one
 * cell is one glyph.
 *
 * `attention` is what the thread did while the reader was elsewhere
 * (`Store.noticeTransition`), so it outlives the state that raised it and is
 * cleared when the reader opens the thread.
 */
export function threadMark(t: Thread, attention: "approval" | "done" | "error" | undefined, pulse: boolean): { glyph: string; color: string } {
  const st = threadShownStatus(t);
  if (attention === "error") return { glyph: "✗", color: T.danger };
  if (st !== "idle" || attention === "approval") return { glyph: "●", color: statusColor(st, pulse) };
  if (threadReviewing(t) > 0) return { glyph: REVIEW_MARK, color: T.awaiting };
  // After the review and before the `✓`, for the review's own reason: the two
  // can never both be true, because a thread with a timer running is not the
  // reader's again (`threadIsFinished`), so no `done` is ever raised over one.
  if (threadOnTimer(t)) return { glyph: TIMER_MARK, color: T.subtle };
  // Beside the timer, and never as the `✗` of a turn that failed: covey holds
  // the work and sends it again when the limit resets, so the row is one to
  // leave alone rather than one to go and read.
  if (threadOnLimit(t)) return { glyph: LIMIT_MARK, color: T.subtle };
  if (attention === "done") return { glyph: "✓", color: T.success };
  return { glyph: t.pinnedAt ? "⋆" : " ", color: statusColor(st, pulse) };
}

/**
 * The colour of a thread's title in the sidebar.
 *
 * Three answers. The open thread keeps `T.text` whatever it is waiting on: the
 * pane beside the sidebar *is* that conversation, and a dim title over it would
 * read as the wrong row being open. A thread asleep on a timer it set
 * is dimmed like an archived one — it is not work the reader has to read, and a
 * sidebar of twenty threads reads better when the three waiting on a clock
 * step back. Everything else is `T.muted`, which is what every row was.
 *
 * The timer, the usage limit and the archive share the dim, and the glyph in
 * the cell before the title (`TIMER_MARK`, `LIMIT_MARK`) is what says which of
 * the three it is. A colour is read
 * from `T` at the moment of painting and never into a constant, because
 * `setTheme` rewrites that object in place.
 */
export function threadTitleColor(t: Thread, o: { active: boolean; archived: boolean }): string {
  if (o.active) return T.text;
  return o.archived || threadOnTimer(t) || threadOnLimit(t) ? T.faint : T.muted;
}

/**
 * How far from the left a row of each kind starts, in columns.
 *
 * One number cannot serve every kind, because they spend different room before
 * the title: a thread row keeps a two-column gutter for the caret or the `◇`
 * and two more for its status dot, while a run, a project and the archive
 * folder spend two columns on a caret and a space. These three put the title of
 * a run and of a run member at the same column as the title of a thread at the
 * same depth, which is what makes the indent read as "under" rather than as a
 * second kind of list.
 *
 * A project is a top-level row, so a thread directly under one is at depth 1.
 * A run the client cannot place in a project sits at depth 0, beside the
 * projects, and keeps the one column they have.
 *
 * A thread title starts four columns to the right of its project title, and
 * `UNDER_PROJECT` is that gap (#50). With a gap of two, the caret of a thread
 * group stood in the column of the project's caret, and a project read as one
 * more conversation. Each level below a thread is two more columns.
 *
 * A project at depth `d - 1` starts at `headIndent(d - 1)`, and its title
 * starts two columns later (the caret and a space). A thread title starts four
 * columns after the thread's indent (the gutter, the dot and a space). So the
 * sum below puts a thread title `UNDER_PROJECT` columns right of the title of a
 * project one level up. At each deeper level both terms grow by two.
 */
export const UNDER_PROJECT = 4;
export function threadIndent(depth: number): number {
  return depth <= 0 ? 1 : headIndent(depth - 1) + 2 + UNDER_PROJECT - 4;
}
/**
 * How far in a heading starts: a fleet, a project, the machines section, and
 * one machine row.
 *
 * Every one of these used to spend a literal — one column for a project, three
 * for a machine — because the tree had one top level. A fleet puts a level
 * above the projects, so the number is read from the depth instead, and the
 * figures a reader has always seen come out of it unchanged when there is one
 * fleet: a project at depth 0 keeps its single column, and a machine at depth
 * 1 keeps its three.
 */
export function headIndent(depth: number): number { return 1 + 2 * depth; }
export function runIndent(depth: number): number { return depth <= 0 ? 1 : threadIndent(depth) + 2; }
export function memberIndent(depth: number): number { return runIndent(depth - 1) + 2; }

function isActive(s: AppState, r: SidebarRow) {
  const at = r.kind === "thread" || r.kind === "chat" ? (r.thread ? { machine: r.machine, thread: r.thread } : undefined) : r.chat;
  return !!at && s.selected?.machine === at.machine && s.selected.threadId === at.thread.id;
}

/**
 * The covey chat's status, in front of the word: the thread row's own mark,
 * but only while there is something to say. An idle chat paints nothing, so
 * the header reads as it always did until the chat needs the reader.
 */
function ChatMark({ row, state }: { row: SidebarRow | undefined; state: AppState }) {
  const mark = row?.thread ? quietMark(state, row.machine, row.thread) : null;
  return mark ? <Text color={mark.color}>{mark.glyph} </Text> : null;
}

/** The mark of a chat, or null while the chat has nothing to say. */
function quietMark(state: AppState, machine: string, t: Thread) {
  const attention = state.attention.get(`${machine}:${t.id}`);
  if (t.status === "idle" && t.pendingApprovals === 0 && !attention) return null;
  return threadMark(t, attention, state.tick % 2 === 0);
}

/**
 * The title of a fleet row or a project row, and after it the mark of its
 * chat. `room` is what the row leaves for both. The title takes the accent
 * while its chat is the open conversation, as the covey title does.
 */
function HeadTitle({ row, state, active, title, room, color }: { row: SidebarRow; state: AppState; active: boolean; title: string; room: number; color: string }) {
  const mark = row.chat ? quietMark(state, row.chat.machine, row.chat.thread) : null;
  return (
    <>
      <Text color={active ? T.accent : color} bold> {truncate(title, Math.max(1, room - (mark ? 2 : 0)))}</Text>
      {mark && <Text color={mark.color}> {mark.glyph}</Text>}
    </>
  );
}

function Row({ row, state, selected, active, width }: { row: SidebarRow; state: AppState; selected: boolean; active: boolean; width: number }) {
  const bg = selected ? T.selection : undefined;
  const m = state.machines.get(row.machine)!;
  switch (row.kind) {
    case "machine": {
      // An offline machine gets its own mark. It used to share "○" with every
      // other kind of silence, so a machine nobody was dialling any more looked
      // exactly like one about to answer (issue #68).
      const dot = connDot(m.conn);
      const dotColor = connColor(m.conn);
      const name = m.info?.name ?? m.saved.name;
      // A machine behind the client is worth more than its os here: the os
      // never changes, and old code on the far end is what wastes an hour.
      const behind = m.conn === "connected" && buildSkew(state.clientBuild, m.info?.build) === "behind";
      // Room here is a dozen characters, so the reason lives in the summary
      // pane; what the row owes the reader is that nothing more will happen
      // unless they ask, which is what "enter to retry" says.
      // A connected machine with nothing on it says so, and what to press:
      // its emptiness has no row of its own now that projects lead the tree.
      const meta = m.copy && m.conn !== "connected" ? "offline · copy" : m.conn === "offline" ? "offline · enter" : m.conn !== "connected" ? m.conn : behind ? "⚠ old build" : machineProjects(m).length === 0 ? "no projects · a" : (m.info?.os ?? "");
      const indent = headIndent(row.depth);
      return (
        <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}>
          <Text color={dotColor}>{dot} </Text>
          <Text color={T.text} bold>{truncate(name.toUpperCase(), width - indent - 5 - meta.length)}</Text>
          {/* The words that say what to press are held to the same bar as the
              mark. Every other row's meta keeps `T.subtle`, which the sidebar
              has always used and which this change does not widen. */}
          <Text color={m.conn === "offline" ? connColor(m.conn) : behind ? T.warning : T.subtle}>  {meta}</Text>
        </Box>
      );
    }
    case "machines": {
      // One section per fleet, so the counts are that fleet's own and not the
      // whole client's: a reader looking at `work` is told how many work
      // machines are away, not how many machines are away somewhere.
      const open = state.expanded[machinesKey(row.fleet ?? DEFAULT_FLEET)] ?? true;
      const keys = fleetMachines(state, row.fleet ?? DEFAULT_FLEET);
      const offline = keys.filter((k) => state.machines.get(k)?.conn === "offline").length;
      const behind = keys.filter((k) => { const x = state.machines.get(k); return x?.conn === "connected" && buildSkew(state.clientBuild, x.info?.build) === "behind"; }).length;
      // Furled, the section still says what needs a person: a machine the
      // client no longer dials, or one on an old build.
      const meta = offline ? `${offline} offline` : behind ? `${behind} old build` : String(keys.length);
      const indent = headIndent(row.depth);
      // The indent, the caret, its space, the two before the meta, and the padding on the right.
      return (
        <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}>
          <Text color={T.subtle}>{open ? "▾" : "▸"}</Text>
          <Text color={T.text} bold> {truncate("MACHINES", width - indent - 5 - meta.length)}</Text>
          <Text color={offline ? connColor("offline") : behind ? T.warning : T.faint}>  {meta}</Text>
        </Box>
      );
    }
    case "fleet": {
      // The row the reader makes a second of: the name of the fleet, what it
      // holds, and a fold over the whole of it. Painted only when there is
      // more than one fleet, so this row never appears to a reader who has
      // not asked for it.
      const open = state.expanded[fleetRowKey(row.fleet ?? DEFAULT_FLEET)] ?? true;
      const { busy = false, waiting = false, count = 0, machineCount = 0 } = row;
      // Furled, the fold may not hide that something inside needs a person —
      // the rule a project row keeps, one level up.
      const agg = !open && (waiting || busy)
        ? <Text color={waiting ? T.awaiting : T.working}>●</Text>
        : <Text color={T.subtle}>{open ? "▾" : "▸"}</Text>;
      const meta = `${count} project${count === 1 ? "" : "s"} · ${machineCount} machine${machineCount === 1 ? "" : "s"}`;
      const indent = headIndent(row.depth);
      // The indent, the caret, the space after it, the two before the meta,
      // and the padding on the right. The name takes what the count leaves,
      // because the count is a fixed short phrase and the name is a reader's.
      return (
        <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}>
          {agg}
          <HeadTitle row={row} state={state} active={active} title={row.fleet ?? ""} room={width - indent - 5 - meta.length} color={T.text} />
          <Text color={T.faint}>  {meta}</Text>
        </Box>
      );
    }
    case "archivedProjects": {
      // A heading of the fleet, beside MACHINES: the projects the reader put
      // away. Painted like that section, because it is one — a fold at the
      // foot of the fleet holding rows that are not the work in hand.
      const open = state.expanded[projectsArchiveKey(row.fleet ?? DEFAULT_FLEET)] ?? false;
      const { busy = false, waiting = false, count = 0 } = row;
      // Furled, the fold still says that something inside is working or waits
      // on a person: archiving a project stops none of its threads.
      const agg = !open && (waiting || busy)
        ? <Text color={waiting ? T.awaiting : T.working}>●</Text>
        : <Text color={T.subtle}>{open ? "▾" : "▸"}</Text>;
      const meta = String(count);
      const indent = headIndent(row.depth);
      return (
        <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}>
          {agg}
          <Text color={T.muted} bold> {truncate("ARCHIVED", width - indent - 5 - meta.length)}</Text>
          <Text color={T.faint}>  {meta}</Text>
        </Box>
      );
    }
    case "empty": {
      // "Nothing here" and "nothing to work in" are different sentences, and
      // the row above an `ARCHIVED 3` is only true of the second. The count
      // rides on the row so this needs no second walk of the tree.
      const indent = headIndent(row.depth);
      const words = row.count ? "projects archived — press a" : "no projects — press a";
      return <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}><Text color={T.subtle} italic>{truncate(words, width - indent - 1)}</Text></Box>;
    }
    case "project": {
      const open = state.expanded[row.groupKey!] ?? true;
      // Every machine in the pool answers the three questions: a fold may
      // never hide that something inside it is working, that something is
      // waiting on a person, or how much there is. `sidebarRows` summed them
      // once, over the walk that found the threads, so a paint reads three
      // fields and scans nothing.
      const { busy = false, waiting = false, count = 0 } = row;
      // A project inside the ARCHIVED section holds no rows, so it has no
      // caret: that column keeps the attention dot and nothing else, because
      // archiving stops no turn and the dot is what says a thread in there is
      // still running. A caret over a fold that opens nothing is a key the
      // reader presses twice and then stops trusting.
      const agg = row.archived
        ? (waiting || busy ? <Text color={waiting ? T.awaiting : T.working}>●</Text> : <Text> </Text>)
        : !open && (waiting || busy) ? <Text color={waiting ? T.awaiting : T.working}>●</Text> : <Text color={T.subtle}>{open ? "▾" : "▸"}</Text>;
      // The last row whose width was a constant rather than a sum of the cells
      // it paints: the indent, the caret or the dot, the space before the
      // title, the space before the number, and the padding on the right. The
      // constant was sized for a count of one digit, and Ink pays for an
      // overfull row by shrinking a cell — the cell it took here was the one
      // holding the caret and the attention dot. So a project with a hundred
      // planned tasks lost the dot that says a member inside it is blocked,
      // and could not even show that it was furled. The number is as long as
      // the work in the project, so the title takes what is left.
      const num = count ? String(count) : "";
      // A pool of more than one machine says so, because the threads under it
      // then carry a machine each.
      const machines = poolMachines(row.pool ?? []);
      const pool = machines > 1 ? ` ${machines}⧉` : "";
      // A project that works from a named branch says which. Two projects of
      // one repository are one row each, one per base branch, and both carry
      // the same title — the base is the only thing that tells the work on
      // `main` from the work on a feature branch. It takes half the room at
      // most, so the title still reads.
      const indent = headIndent(row.depth);
      const room = Math.max(1, width - indent - 4 - num.length - pool.length);
      const branch = row.project!.baseBranch;
      const base = branch ? ` · ${truncate(branch, Math.max(3, Math.floor(room / 2) - 3))}` : "";
      return (
        <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}>
          {agg}
          {/* A project the reader put away is dimmed to `T.muted`, which is
              what the ARCHIVED heading above it paints: it is a name to come
              back to, not the work in hand. Not the `T.faint` of an archived
              thread — this title is bold, and bold faint reads as a fault in
              the terminal rather than as a row that is quiet. */}
          <HeadTitle row={row} state={state} active={active} title={row.project!.title} room={room - base.length} color={row.archived ? T.muted : T.text} />
          <Text color={T.subtle}>{base}</Text>
          <Text color={T.subtle}>{pool}</Text>
          <Text color={T.faint}> {num}</Text>
        </Box>
      );
    }
    case "archived": {
      const open = state.expanded[archiveKey(row.groupKey!)] ?? false;
      // A sibling of the project's threads, so it folds away with the project:
      // the caret lands under the thread titles above it, and "Archived" over
      // the archived titles below it. A thread row spends four columns (the
      // gutter, the dot and a space) before its title, hence the four.
      // The width is the sum of the cells, as every other row in this pane is:
      // the row is 16 columns and the digits of the count, so it always fits.
      const indent = threadIndent(row.depth) + 4;
      return (
        <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}>
          <Text color={T.faint}>{open ? "▾" : "▸"}</Text>
          <Text color={T.subtle}> {truncate("Archived", width - indent - 4 - String(row.count).length)}</Text>
          <Text color={T.faint}> {row.count}</Text>
        </Box>
      );
    }
    case "run": {
      const run = row.run!;
      const open = state.expanded[runKey(row.machine, run.id)] ?? true;
      const t = tallyRun(run);
      // What is left to do, not what is done: a run is watched until it ends.
      const left = t.total - t.merged - t.withdrawn;
      const st = runState(run);
      const meta = st === "planning" ? `${t.total} planned` : st === "finished" ? "done" : `${left} of ${t.total} left`;
      const tint = t.blocked > 0 ? T.awaiting : st === "finished" ? T.success : st === "planning" ? T.subtle : T.working;
      return (
        <Box paddingLeft={runIndent(row.depth)} paddingRight={1} height={1} backgroundColor={bg}>
          <Text color={tint}>{open ? "▾" : "▸"}</Text>
          {/* The caret, its space, the two before the meta, and the padding. */}
          <Text color={T.text}> {truncate(run.name, width - runIndent(row.depth) - 5 - meta.length)}</Text>
          <Text color={T.subtle}>  {meta}</Text>
        </Box>
      );
    }
    case "member": {
      const mem = row.member!;
      const label = runMemberStateLabel(mem.state);
      const who = state.machines.get(row.machine);
      // The member's thread is on whichever machine took the task, which is
      // not always the machine holding the run — so the row says which.
      const on = [...state.machines.values()].find((x) => x.info?.machineId === mem.machineId);
      const where = on?.info?.name ?? "";
      const tint = mem.state === "blocked" ? T.awaiting
        : mem.state === "working" ? T.working
        : mem.state === "merged" ? T.success
        : mem.state === "withdrawn" ? T.faint : T.subtle;
      const right = `${label}${where && where !== who?.info?.name ? ` · ${where}` : ""}`;
      const indent = memberIndent(row.depth);
      // Every column the row spends beside the title: the state mark, the space
      // before the title, the space before the state, and the padding on the
      // right. A row that asks for more than it has is not refused — Ink gives
      // the extra back by shrinking a cell, and the cell it took was the state
      // mark, so a member row painted its state twice in words and never once
      // as the mark this pane reads by.
      //
      // The floor under the title is the other half of that sum: `right` holds
      // the state *and* the name of the machine the task went to, which is as
      // long as somebody's machine name, so the two together outran the width
      // whatever the sum said. The title keeps its floor; the state takes the
      // room that is left and no more.
      const titleW = Math.max(6, width - indent - 4 - right.length);
      const room = width - indent - 4 - titleW;
      const shownRight = room > 0 ? truncate(right, room) : "";
      return (
        <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}>
          <Text color={tint}>{mem.state === "working" ? "●" : mem.state === "blocked" ? "◼" : mem.state === "merged" ? "✓" : mem.state === "withdrawn" ? "–" : "·"}</Text>
          <Text color={mem.state === "withdrawn" ? T.faint : T.muted}> {padTo(truncate(`${mem.task.key} ${mem.task.title}`, titleW), titleW)}</Text>
          <Text color={tint}>{shownRight ? ` ${shownRight}` : ""}</Text>
        </Box>
      );
    }
    case "thread": {
      const t = row.thread!;
      const mark = threadMark(t, state.attention.get(`${row.machine}:${t.id}`), state.tick % 2 === 0);
      const time = relTime(t.lastMessageAt ?? t.createdAt);
      // One row, one line, always. The indent and the two fixed cells below
      // come out of the same width the title is measured against, so a row can
      // never grow a second line — that is what silently breaks the mouse hit
      // test, because `sidebarCells` gives every row exactly one line.
      //
      // A run and its members are measured against this indent — see
      // `threadIndent`.
      const indent = threadIndent(row.depth);
      const open = state.expanded[threadGroupKey(row.machine, t.id)] ?? true;
      // The tree gutter: one fixed two-column cell, so every thread title in
      // the sidebar starts in the same column. It holds the caret when the row
      // heads a group, and otherwise the mark of a thread a program started —
      // a glyph, not a colour, because covey runs over ssh, in tmux, and on
      // terminals with a narrow palette, and colour alone also fails a reader
      // who cannot tell the pair apart.
      //
      // The mark used to sit between the status dot and the title, which
      // pushed an agent's title two columns right and made a thread that is
      // nobody's child read as somebody's child — the indent is the sidebar's
      // one way of saying "under", and nothing else may spend it. A row that is
      // both a group and an agent spends the cell on the caret: what it is
      // holding is the more useful of the two, and its children carry the mark.
      const caret = row.group ? (open ? "▾ " : "▸ ") : row.agent ? `${AGENT_MARK} ` : "  ";
      // What a furled group is holding back, so the way in is visible.
      const held = row.group && !open && row.hidden ? ` ${row.hidden}` : "";
      // Which machine, when the project is on more than one. Short, because
      // the title is what the row is for.
      const tag = row.tag ? ` ${truncate(row.tag, 6)}` : "";
      // The same sum for a thread row: the gutter, the status dot and its
      // space, the space before the time, and the padding on the right. Every
      // piece painted to the right of the title is subtracted here, or the row
      // grows a second line and the mouse hit test silently breaks.
      const titleW = Math.max(4, width - indent - 6 - time.length - held.length - tag.length);
      // The issue the thread took goes before the title, the way a run member
      // row leads with its task key: the number is the link a reader follows,
      // and on a terminal that knows OSC 8 it is one (#108). The link wraps
      // the number only, after the cut, so the row keeps its one line.
      const title = t.issue ? `#${t.issue.number} ${t.title}` : t.title;
      const shown = padTo(truncate(title, titleW), titleW);
      const ref = t.issue ? `#${t.issue.number}` : "";
      const linked = ref && t.issue?.url && webUrl(t.issue.url) && HYPERLINKS && shown.startsWith(ref) ? osc8(t.issue.url, ref) + shown.slice(ref.length) : shown;
      return (
        <Box paddingLeft={indent} paddingRight={1} height={1} backgroundColor={bg}>
          <Text color={row.group ? T.subtle : T.awaiting}>{caret}</Text>
          <Text color={mark.color}>{mark.glyph} </Text>
          <Text color={threadTitleColor(t, { active, archived: !!row.archived })} bold={active}>{linked}</Text>
          <Text color={T.subtle}>{held}</Text>
          <Text color={T.faint}>{tag}</Text>
          <Text color={T.faint}> {time}</Text>
        </Box>
      );
    }
  }
}
