import React from "react";
import { DEFAULT_FLEET } from "@covey/client";
import { isChatProject } from "@covey/protocol";
import { machineLabel, secretPanelKeys, machineFleet } from "../store.js";
import { elide } from "../lines.js";
import { type BarPart, layoutTitleBar, PART_GAP, RIGHT_GAP } from "../titleBar.js";
import { T } from "../theme.js";
import { Box, Text } from "ink";
import { Sidebar } from "../components/Sidebar.js";
import { SIDEBAR_W, HYPERLINKS } from "./shared.js";
import { osc8, webUrl } from "../links.js";
import { OverlayView } from "../components/Overlay.js";
import { TerminalPanel } from "../components/TerminalPanel.js";
import { RunPanel } from "../components/RunPanel.js";
import { DiffPanel } from "../components/DiffPanel.js";
import { Summary } from "../components/Summary.js";
import { panelsFor } from "../panelRows.js";
import { Transcript } from "../components/Transcript.js";
import { Composer } from "../components/Composer.js";
import type { AppCtx } from "./model.js";
import { modelNow } from "./models.js";

/** The colour and weight of one part of the title bar, and its link. */
type BarTone = { color: string; bold?: boolean; link?: string };

/** The title bar of one render, laid out, with the tone of each part. */
type TitleBar = { bar: ReturnType<typeof layoutTitleBar>; barTones: BarTone[] };

/** Computes the hint ladder the title bar shows when nothing was raised. */
function titleBarHints(app: AppCtx): string[] {
  const { pane, scrollFromBottom, state } = app;
  // The hint the bar shows when nothing was raised, longest form first. The
  // bar takes the longest one that fits whole beside the title and shows
  // nothing when none does, so a hint is never cut (`layoutTitleBar`, #87).
  // At its foot each ladder keeps the one thing the screen does not already
  // say: the key a reader could not guess, or — while the transcript is
  // scrolled — that it is, which is the news there and is nowhere else on the
  // screen. The key back follows on the rung above it.
  // The shell's two ladders end on a key and not on a word, because the panel
  // already says it is a shell and already says `running`: what the screen
  // does not say is how to get out of it, and how to stop the thing it runs.
  // The conversation and the sidebar get no hint. A reader stops reading
  // chrome that is on the screen all the time, so the same keys there are
  // noise. The `?` help overlay lists them, and the sidebar's foot shows
  // `? help` when the sidebar has the focus.
  return pane === "run"
    ? ["every key goes to the program · ctrl+` hides", "ctrl+` hides"]
    : pane === "terminal"
    ? (state.terminal!.busy
      ? ["running · ctrl+c interrupt · ctrl+` hides", "ctrl+c interrupt · ctrl+` hides", "ctrl+c interrupt"]
      : ["shell · ↑ recall · ctrl+l clear · ctrl+d end · ctrl+` hides", "↑ recall · ctrl+d end · ctrl+` hides", "ctrl+d end · ctrl+` hides", "ctrl+` hides"])
    : pane === "diff" ? ["diff: j/k scroll · d close", "d close"]
    : scrollFromBottom > 0 ? ["scrolled · cmd+shift+g follows", "scrolled"]
    : [];
}

/** Computes the parts of the title bar and the tone of each part. */
function titleBarParts(app: AppCtx): { barParts: BarPart[]; barTones: BarTone[] } {
  const { state, store, summaryRow } = app;
  const header = state.view?.thread;
  const headerProject = header && state.machines.get(state.view!.machine)?.projects.get(header.projectId);
  // The title bar follows the pane: naming the open thread over a project
  // summary would describe something that is not on screen.
  const summaryMachine = summaryRow ? state.machines.get(summaryRow.machine) : undefined;
  const summaryTitle = summaryRow && (
    summaryRow.kind === "project" ? summaryRow.project!.title
    : summaryRow.kind === "fleet" ? summaryRow.fleet ?? ""
    // A machines header carries no machine of its own, so it says which
    // fleet's it is — and only when there is a second fleet to tell it from,
    // which is the question the pane below it already asks. A reader who
    // never makes one must not meet the word here and nowhere else.
    : summaryRow.kind === "machines" ? (store.fleets().length > 1 ? `${summaryRow.fleet ?? DEFAULT_FLEET} machines` : "machines")
    : (summaryMachine?.info?.name ?? summaryMachine?.saved.name ?? ""));
  // A project's subtitle names its pool, a fleet's and a machines header's
  // counts what is in it, and a machine's says what it is.
  const summarySub = summaryRow && (
    summaryRow.kind === "project" ? (summaryRow.pool ?? []).map((x) => machineLabel(state, x.machine)).join(" · ")
    : summaryRow.kind === "fleet" ? `${summaryRow.machineCount ?? 0} machine${summaryRow.machineCount === 1 ? "" : "s"}`
    : summaryRow.kind === "machines" ? `${summaryRow.count ?? 0}`
    : "machine");
  // The pane's own name first and `keep`, so it is the part that is truncated
  // when the row runs out; everything beside it is shown whole or dropped.
  const barParts: BarPart[] = summaryRow ? [{ text: summaryTitle || "", keep: true }, { text: summarySub || "" }]
    : header ? [
        { text: header.title, keep: true },
        // A chat's own title says what it is about; its hidden project adds nothing.
        { text: isChatProject(headerProject) ? "" : headerProject?.title ?? "" },
        { text: header.pullRequest ? `PR #${header.pullRequest.number}` : "" },
        { text: header.movedTo ? "moved" : "" },
      ]
    : [{ text: "covey — multi-agent TUI", keep: true }];
  // How each part is painted, one entry per part. A parallel list and not a
  // field on `BarPart`, because `layoutTitleBar` is about columns alone. The
  // link belongs here rather than in the row below: a part is painted by the
  // entry beside it, and nothing has to know which index the pull request is.
  const barTones: BarTone[] = summaryRow ? [{ color: T.text, bold: true }, { color: T.subtle }]
    : header ? [{ color: T.text, bold: true }, { color: T.subtle }, { color: T.awaiting, link: webUrl(header.pullRequest?.url) }, { color: T.warning }]
    : [{ color: T.subtle }];
  return { barParts, barTones };
}

/** Computes the title bar: its parts, their tones, the hint and the notice. */
function computeTitleBar(app: AppCtx): TitleBar {
  const { mainW, state } = app;
  const notice = state.notice;
  // The title bar's own width: `mainW`, less the four columns its
  // `paddingX={2}` takes. `layoutTitleBar` shares it out (#87).
  const barRoom = Math.max(0, mainW - 4);
  const barHints = titleBarHints(app);
  // An error or a warning takes the whole bar and the title steps aside: it
  // lasts eight seconds, it is the only channel a failure has, and the row
  // the title names is on the screen in front of the reader anyway. Anything
  // else keeps to two thirds, so the title beside it stays worth reading.
  // The two columns are the gap the notice's own box holds open.
  // `elide`, not `truncate`: a failure reads "what failed: why", and at any
  // pane narrow enough to matter the repository's name is longer than the
  // room. Cut from the end and every clone failure reads the same — "could
  // not clone github.com/owner/repo: no co…" — which is the reader back
  // where they started. A hint gets none of this: it is cut from neither end.
  const loud = notice?.tone === "error" || notice?.tone === "warning";
  const barNotice = notice ? elide(notice.text, loud ? Math.max(0, barRoom - 2) : Math.max(24, Math.floor((barRoom * 2) / 3))) : "";
  const { barParts, barTones } = titleBarParts(app);
  const bar = layoutTitleBar(barParts, notice ? { kind: "notice", text: barNotice } : { kind: "hint", forms: barHints }, barRoom);
  return { bar, barTones };
}

/** Renders the title-bar row from the title bar that `computeTitleBar` made. */
function renderTitleBar(app: AppCtx, { bar, barTones }: TitleBar) {
  const notice = app.state.notice;
  return (
    <Box height={1} paddingX={2} justifyContent="space-between">
      {/* Every part is already cut to the columns it was given, so this
          box asks for no more than the row has and nothing here shrinks
          by design. It keeps its own shrink as a net all the same: Ink
          measures with `string-width` and `layoutTitleBar` with covey's
          own `width`. Since #24 the two agree on every cluster, and a net
          costs nothing. */}
      <Box>
        {bar.parts.map((part, i) => part && (
          <Text key={i} color={barTones[i]?.color} bold={barTones[i]?.bold} wrap="truncate">
            {part.gap ? " ".repeat(PART_GAP) : ""}{barTones[i]?.link && HYPERLINKS ? osc8(barTones[i]!.link!, part.text) : part.text}
          </Text>
        ))}
      </Box>
      {/* Its own box, and one that never shrinks: `space-between`
          otherwise takes the room off both sides at once, and the two
          texts end up against each other with the reason half gone.
          The title gives way instead, because the reader can see the
          row the title names and cannot see the reason. */}
      {bar.right && (
        <Box flexShrink={0} marginLeft={RIGHT_GAP}>
          <Text color={notice ? (notice.tone === "error" ? T.danger : notice.tone === "warning" ? T.warning : notice.tone === "success" ? T.success : T.muted) : T.faint} wrap="truncate">{bar.right}</Text>
        </Box>
      )}
    </Box>
  );
}

/** Renders the main pane: the overlay, the shell, the diff, a summary or the transcript. */
function renderMainPane(app: AppCtx) {
  const { diffLines, layout, mainW, ovCursor, ovFilter, ovToggle, overlayRun, pane, runLines, scrollFromBottom, state, store, summaryRow, terminalLines, transcriptH } = app;
  // Overlays that belong to a machine (update progress, directory browsing)
  // read their live data from that machine's state, not from the overlay.
  const overlayMachine = state.overlay && state.overlay.kind === "update" ? state.machines.get(state.overlay.machine) : undefined;
  const overlayUpdate = state.overlay?.kind === "update" ? (state.overlay.claude ? overlayMachine?.claudeInstall : overlayMachine?.update) ?? null : null;
  const overlayMachineName = overlayMachine?.info?.name ?? overlayMachine?.saved.name;
  return (
    /* `pane`, never a chain of its own: this is the order the keys and
       the mouse follow too, and three readings of it is what #10's
       first draft got wrong. */
    pane === "overlay"
      ? <OverlayView overlay={state.overlay!} cursor={ovCursor} filter={ovFilter} checked={ovToggle} width={mainW} height={transcriptH} update={overlayUpdate} machineName={overlayMachineName} tick={state.tick} run={overlayRun} machineNameOf={(id) => store.machineNameOf(id)} secretKeys={state.overlay!.kind === "secrets" ? secretPanelKeys(state, state.overlay!) : undefined} />
      : pane === "run"
        ? <RunPanel run={state.run!} height={transcriptH} lines={runLines} />
      : pane === "terminal"
        ? <TerminalPanel view={state.terminal!} width={mainW} height={transcriptH} lines={terminalLines} selection={state.selection} />
        : pane === "diff"
          ? <DiffPanel view={state.diffView!} width={mainW} height={transcriptH} lines={diffLines} selection={state.selection} />
          : pane === "summary"
            ? <Summary state={state} row={summaryRow!} width={mainW} height={transcriptH} panel={panelsFor(state.machines, state.order, "summary", transcriptH * 3)} />
            : <Transcript view={state.view} layout={layout} height={transcriptH} scrollFromBottom={scrollFromBottom} width={mainW} selection={state.selection} />
  );
}

export function renderApp(app: AppCtx) {
  const { answerDraft, caret, cells, cursor, draft, editorRows, machineName, mainW, maxEditorRows, menu, pending, rows, sidebarVisible, size, state, transcriptH } = app;

  // ---- render ---------------------------------------------------------------------
  const titleBar = computeTitleBar(app);
  return (
    /* One invariant holds this screen together: nothing covey paints may be
       wider than the terminal it is painted into. Ink's incremental renderer
       writes one screen row per line of its frame and finds the next frame with
       `cursorUp(lines - 1)`; a line the terminal itself has to wrap costs a
       second row Ink never counted, and from there every frame lands a row too
       high — for good, because the lines that would paint over the mess are the
       ones the diff calls unchanged.

       A resize is where that used to happen. Ink registers its own handler for
       the signal inside `render()` and repaints on the spot, from the tree React
       last committed — measured for the terminal that has just gone away — and
       React cannot beat it there: even a synchronous-lane update commits a
       microtask later, after Ink has already written the frame.

       So that frame has to be *right*, not merely cut down to size. This box is
       `100%` of the yoga root, which Ink resizes before it repaints; the pane
       beside the sidebar takes the remainder; and the three panes that set a
       width of their own inside it — `Composer`, `DiffPanel`, `OverlayView` —
       take theirs from their parent. `size` is still what every layout sum
       reads, and stays so. It is the *boxes* that may not trust it, because a
       box is what the stale frame is measured with.

       A clip here would do the same job in one line, and the first draft of this
       had one. Measured at this size on this project's Pi, it costs 3–4 ms of a
       34 ms paint — around a tenth of the budget #78 spent four commits buying —
       because a clip on the stack puts an uncached `sliceAnsi` through every
       write of every frame, for ever, to bound the one frame a resize paints.
       Correct widths measure the same as no fix at all. `resize.test.ts` holds
       the invariant, a case per pane. */
    <Box width="100%" height={size.rows} flexDirection="row">
      {sidebarVisible && <Sidebar state={state} rows={rows} cells={cells} cursor={cursor} width={SIDEBAR_W} focused={state.focus === "sidebar"} panel={app.panel} />}
      {/* The remainder, whatever the sidebar took — `mainW` is the same number
          in a frame whose `size` is current, and the right one in a frame whose
          `size` is a terminal ago. */}
      <Box flexDirection="column" flexGrow={1}>
        {/* Every `Text` on this row is cut, never wrapped. The row is one
            line, and a `Text` that overruns a `height={1}` box wraps inside
            it: Ink lays the extra rows out and the frame paints over them, so
            what the reader keeps is the *last* few columns of the text and
            not the first. A notice then reads “… again” for a sentence that
            named the repository and the one thing that would fix it (#176).
            `truncate` keeps the front and says there is more, which is the
            half a reader can act on. */}
        {renderTitleBar(app, titleBar)}
        {/* Truncated because this is a length, not a box: laid out with a
            `mainW` from the terminal before last it would wrap onto a second row
            and make the frame taller than the screen it is going to. */}
        <Box height={1}><Text color={T.border} wrap="truncate">{"─".repeat(Math.max(0, mainW))}</Text></Box>
        <Box height={transcriptH} flexDirection="column">
          {renderMainPane(app)}
        </Box>
        <Composer thread={state.view?.thread ?? null} value={draft} cursor={caret} focused={state.focus === "composer"} width={mainW} pending={pending} machineName={machineName} model={state.view?.thread ? modelNow(app, { hover: "thread", target: { machine: state.view.machine, fleet: machineFleet(state, state.view.machine), projectId: state.view.thread.projectId, threadId: state.view.thread.id } }).name : ""} rows={editorRows} maxRows={maxEditorRows} answerDraft={answerDraft} menu={menu} selection={state.selection} />
      </Box>
    </Box>
  );
}
