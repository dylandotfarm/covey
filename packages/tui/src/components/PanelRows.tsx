import React from "react";
import { Box, Text } from "ink";
import { T } from "../theme.js";
import { truncate } from "../lines.js";
import { hyperlinksEnabled, osc8 } from "../links.js";
import { panelPlain } from "@covey/client";
import type { PanelTone } from "@covey/protocol";
import type { PanelCell } from "../panelRows.js";

const HYPERLINKS = hyperlinksEnabled();

/** The bar of a meter: a fixed few cells, so every row of a panel lines up. */
const BAR = 6;
const bar = (f: number) => { const on = Math.round(f * BAR); return "▰".repeat(on) + "▱".repeat(BAR - on); };

const toneColor = (t: PanelTone | "ok" | "idle" | "error") => (t === "ok" ? T.success : t === "warn" ? T.warning : t === "error" ? T.danger : T.subtle);

/**
 * The rows of a panel, painted with Ink. What a row *says* is `panelPlain` and
 * is the same on the page and on the phone; this adds the dot, the bar and the
 * underline, which each client draws its own way. Every row is one line and is
 * cut to the width, because a row that wraps would move the list under it and
 * the mouse hit test would read the wrong row.
 */
export function PanelRows({ cells, width }: { cells: PanelCell[]; width: number }) {
  const w = Math.max(1, width - 2);
  return (
    <Box flexDirection="column" paddingX={1} flexShrink={0}>
      {cells.map((c, i) => <Cell key={i} cell={c} width={w} />)}
    </Box>
  );
}

function Cell({ cell, width }: { cell: PanelCell; width: number }) {
  switch (cell.kind) {
    case "title": return <Box height={1}><Text color={cell.tone === "error" ? T.danger : T.muted} bold wrap="truncate">{truncate(cell.text, width)}</Text></Box>;
    case "notice": return <Box height={1}><Text color={cell.tone === "error" ? T.danger : T.subtle} wrap="truncate">{truncate(cell.text, width)}</Text></Box>;
    case "more": return <Box height={1}><Text color={T.faint} wrap="truncate">{truncate(cell.text, width)}</Text></Box>;
    case "rule": return <Box height={1}><Text color={T.border}>{"─".repeat(width)}</Text></Box>;
    case "line": return <Line cell={cell} width={width} />;
  }
}

function Line({ cell, width }: { cell: Extract<PanelCell, { kind: "line" }>; width: number }) {
  const l = cell.line;
  const plain = panelPlain(l);
  if (l.kind === "status") {
    const lead = l.label ? `${l.label}: ` : "";
    return <Box height={1}><Text wrap="truncate"><Text color={toneColor(l.tone ?? "idle")}>● </Text><Text color={T.text}>{truncate(lead + l.text, width - 2)}</Text></Text></Box>;
  }
  if (l.kind === "meter") {
    const lead = l.label ? `${l.label} ` : "";
    return <Box height={1}><Text wrap="truncate"><Text color={T.muted}>{lead}</Text><Text color={T.accent}>{bar(l.fraction ?? 0)}</Text><Text color={T.text}> {truncate(l.text, Math.max(1, width - lead.length - BAR - 1))}</Text></Text></Box>;
  }
  if (l.link) {
    const shown = truncate(plain, width);
    return <Box height={1}><Text color={T.accent} underline wrap="truncate">{HYPERLINKS ? osc8(l.link.url, shown) : shown}</Text></Box>;
  }
  return <Box height={1}><Text color={T.text} wrap="truncate">{truncate(plain, width)}</Text></Box>;
}
