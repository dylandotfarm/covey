import React from "react";
import { Box, Text } from "ink";
import type { AppState } from "../store.js";
import type { Line } from "../lines.js";
import { T } from "../theme.js";

/**
 * The screen of a `!` command, in place of the transcript.
 *
 * In place of, as every pane here is: Ink cannot paint under
 * `position="absolute"`. One header row says what runs and the one key that
 * is covey's; every other row is the program's own screen, cell for cell, as
 * `TermScreen` keeps it. The program was told the size of these rows, so
 * nothing here wraps or scrolls.
 */
export function RunPanel({ run, height, lines }: { run: NonNullable<AppState["run"]>; height: number; lines: Line[] }) {
  const body = lines.slice(0, Math.max(1, height - 1));
  return (
    /* `100%`, not `width`: see the root box in `app/view.tsx`. */
    <Box flexDirection="column" width="100%" height={height} paddingX={1}>
      <Box height={1}>
        <Text color={T.text} bold>$ </Text>
        <Text color={T.text} wrap="truncate">{run.command}</Text>
        <Text color={T.subtle}>  ctrl+` hides</Text>
      </Box>
      {body.map((l, i) => (
        <Text key={i} wrap="truncate">{l.length === 0 ? " " : l.map((s, j) => <Text key={j} color={s.color} backgroundColor={s.bg} bold={s.bold} dimColor={s.dim} italic={s.italic} inverse={s.inverse}>{s.text}</Text>)}</Text>
      ))}
    </Box>
  );
}
