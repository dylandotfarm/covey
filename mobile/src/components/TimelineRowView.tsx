/**
 * One row of a transcript (issue #168).
 *
 * The fold is not decided here. `timelineRows` in `@covey/client` decides it —
 * pure, node-tested, and read by the TUI, the web client and this one — so a
 * chain starts and ends in the same place on a phone's browser and in a phone's
 * app (#149). This file paints what that function returned and nothing more.
 *
 * Two rules from the rest of covey are load-bearing here:
 *
 *  - **No two rows share a key.** A chain's key is `chain:<id>` and never its
 *    head item's own id, or one tap opens both. `TimelineRow.key` already
 *    carries the right one; never substitute `item.id`.
 *  - **A row is rebuilt only when it changed.** `rowSignature` is that test, and
 *    the memo below uses it. A paint runs on every frame of a turn, and a row
 *    rebuilt under a finger loses the tap.
 */
import { memo, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Image } from "expo-image";
import { approvalFold, askRouteLabel, supervisorTurn, chainLabel, isLocalItem, localItemMark, shellFailed, shellStatus, type LocalUserItem, type TimelineRow } from "@covey/client";
import { attachmentKind, relTime, rowSignature } from "@covey/web";
import { questionAnswers, questionAsks, type ApprovalItem, type Attachment, type QuestionItem, type ShellRunItem, type TimelineItem } from "@covey/protocol";
import { MONO, SIZE, T } from "../theme";
import { Markdown, type MarkdownContext } from "./Markdown";
import { Icon } from "../Icon";

/** What a row needs from the thread screen. */
export interface RowContext extends MarkdownContext {
  /** Open or shut a foldable row. The key is the row's own. */
  onToggle: (key: string) => void;
  onApproval: (item: ApprovalItem, behavior: "allow" | "deny", always: boolean) => void;
  onQuestion: (item: QuestionItem, answers: string[]) => void;
  /** A file in the thread's own store, as a URL this device can load. */
  fileSrc: (path: string) => string;
  /** Show the screen of a running `!` command the reader put away (#253). */
  onShowRun: (terminalId: string) => void;
  /** Send a message that failed again, or take it back into the composer. */
  onLocalSend: (turnId: string, act: "retry" | "edit") => void;
}

/**
 * A message the reader sent that the daemon has not put in the transcript
 * yet. It looks like the message it will be, with one quiet mark under it
 * while it goes. A failed one says so: a tap sends it again, and "Edit" puts
 * it back in the composer.
 */
function LocalMessageView({ item, ctx }: { item: LocalUserItem; ctx: RowContext }) {
  const mark = localItemMark(item, "Tap");
  const failed = item.local === "failed" || item.local === "waiting";
  const turnId = item.turnId!;
  return (
    <View style={[st.user, failed ? { borderWidth: StyleSheet.hairlineWidth, borderColor: T.danger } : null]}>
      <Text style={{ color: T.text, fontSize: SIZE.body }}>{item.text}</Text>
      {mark === null ? null : failed ? (
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 12, marginTop: 4 }}>
          {item.local === "failed"
            ? <Pressable onPress={() => ctx.onLocalSend(turnId, "retry")} hitSlop={8}><Text style={{ color: T.danger, fontSize: SIZE.small }}>{mark}</Text></Pressable>
            : <Text style={{ color: T.subtle, fontSize: SIZE.small }}>{mark}</Text>}
          <Pressable onPress={() => ctx.onLocalSend(turnId, "edit")} hitSlop={8}><Text style={{ color: T.subtle, fontSize: SIZE.small, textDecorationLine: "underline" }}>Edit</Text></Pressable>
        </View>
      ) : <Text style={{ color: T.subtle, fontSize: 10, marginTop: 3, textAlign: "right" }}>{mark}</Text>}
    </View>
  );
}

/** An approval: the act it asks for, and Allow and Deny while nobody has answered. */
function ApprovalCard({ item, ctx, open, onToggle }: { item: ApprovalItem; ctx: RowContext; open: boolean; onToggle: () => void }) {
  // A decided approval says what was decided and offers nothing to press:
  // a button on an answered question reads as one still waiting, and the
  // daemon answers a second tap with "request no longer pending".
  const decided = item.status !== "pending";
  // A question covey asks itself is one line and yes or no (#331): the reader
  // heard why in the conversation, and the details fold under the line.
  const fold = approvalFold(item);
  if (fold) return (
    <View style={[st.tool, { borderWidth: StyleSheet.hairlineWidth, borderColor: decided ? T.border : T.awaiting }]}>
      <Text style={{ color: decided ? T.subtle : T.text, fontSize: SIZE.body }}>
        {decided ? `${fold.line} · ${APPROVAL_WORD[item.status]}` : fold.line}
      </Text>
      <RouteLine item={item} />
      <Pressable onPress={onToggle} accessibilityRole="button">
        <Text style={{ color: T.subtle, fontSize: 10 }}>{open ? "▾ details" : "▸ details"}</Text>
      </Pressable>
      {open ? <Text style={st.output} selectable>{fold.details}</Text> : null}
      {decided ? null : (
        <View style={st.act}>
          <Act label="Yes" tone="allow" onPress={() => ctx.onApproval(item, "allow", false)} />
          <Act label="No" tone="deny" onPress={() => ctx.onApproval(item, "deny", false)} />
        </View>
      )}
    </View>
  );
  return (
    <View style={[st.tool, { borderWidth: StyleSheet.hairlineWidth, borderColor: decided ? T.border : T.awaiting }]}>
      <Text style={{ color: decided ? T.subtle : T.awaiting, fontSize: SIZE.small, fontWeight: "600" }}>
        {decided ? `${item.toolName} · ${APPROVAL_WORD[item.status]}` : `${item.toolName} wants permission`}
      </Text>
      <RouteLine item={item} />
      <Text style={st.toolName} numberOfLines={6}>{item.summary ?? JSON.stringify(item.input)}</Text>
      {decided ? null : (
        <View style={st.act}>
          <Act label="Allow" tone="allow" onPress={() => ctx.onApproval(item, "allow", false)} />
          {item.suggestions?.length ? <Act label="Always allow" tone="allow" onPress={() => ctx.onApproval(item, "allow", true)} /> : null}
          <Act label="Deny" tone="deny" onPress={() => ctx.onApproval(item, "deny", false)} />
        </View>
      )}
    </View>
  );
}

/**
 * A `covey ask:` turn (#331) or a `covey check-in:` turn: the supervisor's input, not a question for the
 * reader, so it is one folded covey line that opens on a tap.
 */
function AskTurn({ item, own, open, ctx, onToggle }: { item: TimelineItem; own: { name: string; lead: string }; open: boolean; ctx: RowContext; onToggle: () => void }) {
  return (
    <Pressable onPress={onToggle} style={st.system} accessibilityRole="button">
      <Text style={{ color: T.muted, fontSize: SIZE.small }} numberOfLines={open ? undefined : 1}>
        <Text style={{ color: T.awaiting, fontWeight: "600" }}>{open ? "▾" : "▸"} {own.name}</Text> · {own.lead}
      </Text>
      {open && item.kind === "user" ? <Markdown text={item.text} ctx={ctx} /> : null}
    </Pressable>
  );
}

/**
 * The line under a request of a spawned thread (#54): it went to the supervisor,
 * or it came back to the reader and why. The words are `askRouteLabel`, which the
 * terminal and the page also paint, so the three clients say one thing. Only a
 * pending request has the line, because an answered one waits on nobody.
 */
function RouteLine({ item }: { item: ApprovalItem | QuestionItem }) {
  const text = item.status === "pending" ? askRouteLabel(item.route) : null;
  if (!text) return null;
  const escalated = item.route?.state === "escalated";
  return <Text style={{ color: escalated ? T.warning : T.subtle, fontSize: SIZE.small }}>{text}</Text>;
}

/** What a decided approval says it was. */
const APPROVAL_WORD: Record<ApprovalItem["status"], string> = {
  pending: "waiting",
  allowed: "allowed",
  denied: "denied",
  expired: "expired: nobody answered",
};

const st = StyleSheet.create({
  wrap: { paddingHorizontal: 14, paddingVertical: 5 },
  user: {
    alignSelf: "flex-end", maxWidth: "88%", backgroundColor: T.userBg,
    borderRadius: 14, borderBottomRightRadius: 4, paddingHorizontal: 12, paddingVertical: 9,
  },
  system: {
    alignSelf: "stretch", borderLeftWidth: 3, borderLeftColor: T.awaiting,
    paddingLeft: 10, paddingVertical: 4, backgroundColor: T.surface, borderRadius: 6,
  },
  fold: {
    flexDirection: "row", alignItems: "center", gap: 8,
    backgroundColor: T.surface, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9,
  },
  label: { color: T.muted, fontSize: SIZE.small, flex: 1 },
  tool: { backgroundColor: T.surface, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, gap: 4 },
  toolName: { fontFamily: MONO, fontSize: 12.5, color: T.muted },
  output: { fontFamily: MONO, fontSize: 11.5, color: T.subtle, backgroundColor: T.surfaceAlt, borderRadius: 6, padding: 8 },
  note: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, gap: 6 },
  chip: {
    flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start",
    backgroundColor: T.surfaceAlt, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4,
  },
  option: {
    borderWidth: StyleSheet.hairlineWidth, borderColor: T.accent, borderRadius: 8,
    paddingHorizontal: 12, paddingVertical: 9, marginTop: 6,
  },
  act: { flexDirection: "row", gap: 8, marginTop: 8, flexWrap: "wrap" },
});

/** A button inside a row: an approval, an answer. */
function Act({ label, onPress, tone }: { label: string; onPress: () => void; tone: "allow" | "deny" | "plain" }) {
  const colour = tone === "allow" ? T.success : tone === "deny" ? T.danger : T.surfaceAlt;
  return (
    <Pressable
      onPress={onPress}
      android_ripple={{ color: T.surfaceAlt }}
      style={{ backgroundColor: colour, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 }}
    >
      <Text style={{ color: tone === "plain" ? T.text : "#ffffff", fontSize: SIZE.small, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

/** The files on a message or a note, as chips and pictures. */
function Files({ files, ctx }: { files: Attachment[]; ctx: RowContext }) {
  return (
    <View style={{ gap: 6 }}>
      {files.map((f, i) => {
        const kind = attachmentKind(f);
        // `path`, never `name`: `/file` resolves what it is given and demands
        // the answer sit inside that thread's store. A bare name lands outside
        // it and the daemon refuses — which read as "that machine would not
        // send the file" on every picture in the app.
        const src = f.path ? ctx.fileSrc(f.path) : "";
        if (kind === "image" || kind === "video") {
          // An agent showing its own work paints inline, the same way a reader's
          // own drop does (#160). A tap opens the route.
          return (
            <Pressable key={i} onPress={ctx.onMedia ? () => ctx.onMedia!(src, f.name) : undefined}>
              <Image source={{ uri: src }} style={{ width: "100%", height: 200, borderRadius: 8, backgroundColor: T.surfaceAlt }} contentFit="contain" />
              <Text style={{ color: T.subtle, fontSize: 11, marginTop: 2 }}>{f.name}{kind === "video" ? " · tap to play" : ""}</Text>
            </Pressable>
          );
        }
        return (
          <View key={i} style={st.chip}>
            <Icon name="file" size={15} colour={T.muted} />
            <Text style={{ color: T.muted, fontSize: SIZE.small }}>{f.name}</Text>
          </View>
        );
      })}
    </View>
  );
}

/**
 * One to four questions, and the answers to them.
 *
 * The web client's own rules, kept exactly: a single question with options is
 * answered by the tap, and anything else — several questions, or one with no
 * options — waits for the send, because a half-answered set must not go.
 *
 * The answers live in this component and not in the store. They are not state a
 * daemon has any business in until they are sent, and a keystroke here must not
 * cost a frame anywhere else.
 */
function QuestionCard({ item, ctx }: { item: QuestionItem; ctx: RowContext }) {
  const asks = questionAsks(item);
  const given = questionAnswers(item);
  const pending = item.status === "pending";
  const [answers, setAnswers] = useState<string[]>(() => asks.map((_, i) => given[i] ?? ""));

  const put = (i: number, value: string) => setAnswers((prev) => {
    const next = [...prev];
    next[i] = value;
    return next;
  });

  const send = (all: string[]) => { if (all.every(Boolean)) ctx.onQuestion(item, all); };

  return (
    <View style={[st.tool, { borderWidth: StyleSheet.hairlineWidth, borderColor: pending ? T.accent : T.border }]}>
      <RouteLine item={item} />
      {asks.map((ask, i) => (
        <View key={i} style={{ gap: 4, marginBottom: 6 }}>
          {ask.header ? <Text style={{ color: T.accent, fontSize: 10 }}>{ask.header}</Text> : null}
          {/* Verbatim. The CLI keys the answer by this exact string. */}
          <Text style={{ color: T.text, fontSize: SIZE.body }}>{ask.question}</Text>
          {!pending ? (
            <Text style={{ color: T.muted, fontSize: SIZE.small }}>{given[i] ?? "—"}</Text>
          ) : (
            <>
              {(ask.options ?? []).map((o, j) => {
                const chosen = answers[i] === o.label;
                return (
                  <Pressable
                    key={j}
                    style={[st.option, chosen ? { backgroundColor: T.accentDim } : null]}
                    onPress={() => {
                      const next = [...answers];
                      next[i] = o.label;
                      setAnswers(next);
                      // One question with options answers on the tap. More than
                      // one waits for the send.
                      if (asks.length === 1) send(next);
                    }}
                  >
                    <Text style={{ color: T.text, fontSize: SIZE.body }}>{o.label}</Text>
                    {o.description ? <Text style={{ color: T.subtle, fontSize: SIZE.small }}>{o.description}</Text> : null}
                  </Pressable>
                );
              })}
              <TextInput
                placeholder={ask.options ? "Or type an answer" : "Your answer"}
                placeholderTextColor={T.faint}
                value={answers[i] ?? ""}
                onChangeText={(t) => put(i, t)}
                style={{ color: T.text, fontSize: SIZE.body, backgroundColor: T.surfaceAlt, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, marginTop: 4 }}
              />
            </>
          )}
        </View>
      ))}
      {pending && (asks.length > 1 || asks.every((x) => !x.options)) ? (
        <View style={st.act}>
          <Act label="Answer" tone="allow" onPress={() => send(answers)} />
        </View>
      ) : null}
    </View>
  );
}

function ItemView({ item, open, ctx, onToggle }: {
  item: TimelineItem; open: boolean; ctx: RowContext; onToggle: () => void;
}) {
  switch (item.kind) {
    case "user":
      // A message covey wrote itself is its own kind of block, with a rail, on
      // the left; the reader's own go to the right edge. The same split the TUI
      // makes, for the same reason: a reader must tell the two apart at a glance.
      const own = supervisorTurn(item);
      if (own) return <AskTurn item={item} own={own} open={open} ctx={ctx} onToggle={onToggle} />;
      if (isLocalItem(item)) return <LocalMessageView item={item} ctx={ctx} />;
      return item.system ? (
        <View style={st.system}>
          <Text style={{ color: T.awaiting, fontSize: 10, marginBottom: 2 }}>covey</Text>
          <Markdown text={item.text} ctx={ctx} />
        </View>
      ) : (
        <View style={st.user}>
          <Text style={{ color: T.text, fontSize: SIZE.body }}>{item.text}</Text>
          {item.attachments?.length ? <View style={{ marginTop: 6 }}><Files files={item.attachments} ctx={ctx} /></View> : null}
          {item.queued ? <Text style={{ color: T.subtle, fontSize: 10, marginTop: 3 }}>queued</Text> : null}
        </View>
      );

    case "assistant": return <Markdown text={item.text} ctx={ctx} live />;

    case "thinking":
      // A thought folds away and its text is never sent to the summariser, but
      // a reader who opened the row asked to read it.
      return (
        <Pressable onPress={onToggle} style={st.fold}>
          <Text style={{ color: T.subtle, fontSize: SIZE.small, flex: 1, fontStyle: "italic" }} numberOfLines={open ? undefined : 1}>
            {open ? item.text : "thought"}
          </Text>
        </Pressable>
      );

    case "tool":
      return (
        <Pressable onPress={onToggle} style={st.tool}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: item.status === "error" || item.isError ? T.danger : item.status === "running" ? T.working : T.faint }} />
            <Text style={[st.toolName, { flex: 1 }]} numberOfLines={open ? undefined : 1}>{item.summary || item.toolName}</Text>
            {item.durationMs !== null ? <Text style={{ color: T.faint, fontSize: 10 }}>{Math.round(item.durationMs / 100) / 10}s</Text> : null}
          </View>
          {item.background?.state === "running" ? <Text style={{ color: T.working, fontSize: 10 }}>running in the background</Text> : null}
          {open ? (
            <>
              <Text style={st.output} selectable>{JSON.stringify(item.input, null, 1)}</Text>
              {item.output ? <Text style={st.output} selectable numberOfLines={40}>{item.output}</Text> : null}
            </>
          ) : null}
        </Pressable>
      );

    case "approval":
      return <ApprovalCard item={item} ctx={ctx} open={open} onToggle={onToggle} />;

    case "question":
      return <QuestionCard item={item} ctx={ctx} />;

    case "note":
      // A note carries no chain, so a picture never folds away into a chain row.
      return (
        <View style={[st.note, { backgroundColor: item.tone === "warning" ? "#2a2113" : T.surface }]}>
          <Text style={{ color: item.tone === "warning" ? T.warning : T.muted, fontSize: SIZE.small }}>{item.text}</Text>
          {item.files?.length ? <Files files={item.files} ctx={ctx} /> : null}
        </View>
      );

    case "error":
      return (
        <View style={[st.note, { borderWidth: StyleSheet.hairlineWidth, borderColor: T.danger }]}>
          <Text style={{ color: T.danger, fontSize: SIZE.small }} selectable>{item.text}</Text>
        </View>
      );
    case "shell": return <ShellView item={item} open={open} ctx={ctx} />;
  }
}

/**
 * A `!` command. The phone shows what it printed. A command that draws a
 * screen shows it in place of the transcript (`RunView`), so its block here is
 * what a reader who put that screen away taps to bring it back.
 */
function ShellView({ item, open, ctx }: { item: ShellRunItem; open: boolean; ctx: RowContext }) {
  const live = item.status === "running" && item.panel && item.terminalId;
  return (
    <View style={st.tool}>
      <Text style={[st.toolName, { color: T.text, fontWeight: "600" }]} selectable>$ {item.command}</Text>
      {item.output ? <Text style={st.output} selectable numberOfLines={open ? undefined : 20}>{item.cutLines ? `… ${item.cutLines} earlier lines\n` : ""}{item.output}</Text> : null}
      <Text style={{ color: shellFailed(item) ? T.warning : T.subtle, fontSize: 10, fontStyle: "italic" }}>
        {shellStatus(item)}
      </Text>
      {live ? (
        <Pressable onPress={() => ctx.onShowRun(item.terminalId!)} style={st.fold} accessibilityRole="button">
          <Text style={{ color: T.accent, fontSize: SIZE.small }}>Show the screen</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function RowBody({ row, ctx }: { row: TimelineRow; ctx: RowContext }) {
  if (row.kind === "chain") {
    // Until the model's sentence lands, and for good when it is off, the client
    // counts the calls rather than reading them.
    const label = row.label || chainLabel(row.items);
    return (
      <View style={{ gap: 4 }}>
        <Pressable onPress={() => ctx.onToggle(row.key)} style={st.fold}>
          <Icon name={row.open ? "open" : "shut"} size={16} colour={T.faint} />
          <Text style={st.label} numberOfLines={row.open ? undefined : 2}>{label}</Text>
          {row.failed > 0 ? <Text style={{ color: T.danger, fontSize: 10 }}>{row.failed} failed</Text> : null}
          {row.running > 0 ? <Text style={{ color: T.working, fontSize: 10 }}>{row.running} running</Text> : null}
          {row.durationMs !== null ? <Text style={{ color: T.faint, fontSize: 10 }}>{Math.round(row.durationMs / 1000)}s</Text> : null}
        </Pressable>
        {row.open ? (
          <View style={{ gap: 4, paddingLeft: 10 }}>
            {row.items.map((it) => (
              <ItemView key={it.id} item={it} open={false} ctx={ctx} onToggle={() => ctx.onToggle(row.key)} />
            ))}
          </View>
        ) : null}
      </View>
    );
  }
  if (row.kind === "said") {
    return (
      <View style={{ gap: 4 }}>
        <Pressable onPress={() => ctx.onToggle(row.key)} style={st.fold}>
          <Icon name={row.open ? "open" : "shut"} size={16} colour={T.faint} />
          <Text style={st.label} numberOfLines={2}>{row.open ? "said" : row.items.length > 1 ? `${row.lead}  +${row.items.length - 1} more` : row.lead}</Text>
        </Pressable>
        {row.open ? (
          <View style={{ gap: 6, paddingLeft: 10 }}>
            {row.items.map((it) => <ItemView key={it.id} item={it} open ctx={ctx} onToggle={() => ctx.onToggle(row.key)} />)}
          </View>
        ) : null}
      </View>
    );
  }
  return <ItemView item={row.item} open={row.open} ctx={ctx} onToggle={() => ctx.onToggle(row.key)} />;
}

/**
 * One row, rebuilt only when it changed.
 *
 * `rowSignature` is the same test the web client's renderer uses, and it cannot
 * be item identity: a chain row says how many calls ran, how long they took and
 * how many failed, so it changes when any item under it does.
 */
export const TimelineRowView = memo(
  function TimelineRowView({ row, ctx }: { row: TimelineRow; ctx: RowContext }) {
    return <View style={st.wrap}><RowBody row={row} ctx={ctx} /></View>;
  },
  (a, b) => a.ctx === b.ctx && rowSignature(a.row) === rowSignature(b.row),
);

/** The time under the last row of a turn, refreshed by the clock and nothing else. */
export function RowTime({ iso }: { iso: string }) {
  return <Text style={{ color: T.faint, fontSize: 10, paddingHorizontal: 16, paddingBottom: 4 }}>{relTime(iso)}</Text>;
}
