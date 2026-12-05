/**
 * The screen of a `!` command, in place of the transcript (#253).
 *
 * The cells come from `PhoneScreen` and are painted as one `<Text>` per row in
 * a monospace font, at a fixed size the device's font scale does not move,
 * because a cell that grows breaks every column the program drew. Under the
 * screen are what a phone has no other way to do: the links on the screen as
 * buttons, the keys it has no key for, and a line to type or paste into.
 */
import { useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type LayoutChangeEvent } from "react-native";
import { RUN_KEYS } from "@covey/client";
import { RUN_CELL, RUN_FONT, type LiveRun } from "../run";
import type { Run } from "../termScreen";
import { MONO, T } from "../theme";
import { store } from "../store";

interface Props {
  live: LiveRun;
  onHide: () => void;
  onKey: (data: string) => void;
  onLine: (text: string) => void;
  onSize: (cols: number, rows: number) => void;
  bottomInset: number;
}

/** `RunView`, bound to the store's one running command. */
export function ThreadRun({ live, bottomInset }: { live: LiveRun; bottomInset: number }) {
  return (
    <RunView
      live={live}
      onHide={() => store.run.hide()}
      onKey={(data) => store.run.input(data)}
      onLine={(text) => void store.run.sendLine(text)}
      onSize={(cols, rows) => store.run.setSize(cols, rows)}
      bottomInset={bottomInset}
    />
  );
}

export function RunView({ live, onHide, onKey, onLine, onSize, bottomInset }: Props) {
  const [line, setLine] = useState("");
  const rows = live.screen?.paint() ?? [];
  const layout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    onSize(Math.max(20, Math.floor((width - 8) / RUN_CELL.w)), Math.max(4, Math.floor((height - 8) / RUN_CELL.h)));
  };
  const send = () => { onLine(line); setLine(""); };
  return (
    <View style={[st.wrap, { paddingBottom: 8 + bottomInset }]}>
      <View style={st.head}>
        <Text style={st.title} numberOfLines={1}>$ {live.item.command}</Text>
        <Pressable onPress={onHide} style={st.btn} accessibilityLabel="Show the transcript"><Text style={st.btnText}>Transcript</Text></Pressable>
      </View>
      <View style={st.screen} onLayout={layout}>
        {/* Sideways, for a pty another client sized wider than this screen. */}
        <ScrollView horizontal keyboardShouldPersistTaps="always"><View>
        {live.screen ? rows.map((row, y) => (
          <Text key={y} style={st.row} numberOfLines={1} allowFontScaling={false}>
            {row.length ? row.map((run, x) => <Text key={x} style={runStyle(run)} allowFontScaling={false}>{cells(run.text)}</Text>) : NBSP}
          </Text>
        )) : <Text style={[st.row, { color: live.error ? T.danger : T.subtle }]}>{live.error ?? "attaching…"}</Text>}
        </View></ScrollView>
      </View>
      {live.links.map((url) => (
        <Pressable key={url} onPress={() => void Linking.openURL(url).catch(() => {})} style={st.link} accessibilityRole="link">
          <Text style={{ color: T.accent, fontSize: 12 }} numberOfLines={3}>{url}</Text>
        </Pressable>
      ))}
      <ScrollView horizontal keyboardShouldPersistTaps="always" style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 6 }}>
        {RUN_KEYS.map((k) => (
          <Pressable key={k.name} onPress={() => onKey(k.data)} style={st.key} accessibilityLabel={k.name}>
            <Text style={st.keyText}>{k.label}</Text>
          </Pressable>
        ))}
      </ScrollView>
      <View style={st.input}>
        <TextInput
          style={st.line}
          value={line}
          onChangeText={setLine}
          onSubmitEditing={send}
          submitBehavior="submit"
          placeholder="Type or paste, then send"
          placeholderTextColor={T.subtle}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="send"
        />
        <Pressable onPress={send} style={[st.btn, { borderColor: T.accent }]} accessibilityLabel="Send to the command"><Text style={st.btnText}>Send</Text></Pressable>
      </View>
    </View>
  );
}

const NBSP = "\u00a0";

/**
 * A run's text with every space made a non-breaking one. A row is one line
 * that must not wrap, and a renderer may collapse ordinary spaces on such a
 * line (react-native-web does): the indent a program drew goes, and a blank
 * row takes no height, so every row under it moves up.
 */
function cells(text: string): string {
  return text.replace(/ /g, NBSP);
}

/** One run's style. Inverse swaps the two colours, and the defaults stand in for a colour the program left alone. */
function runStyle(r: Run) {
  const fg = r.color ?? T.text;
  const bg = r.bg;
  return {
    color: r.inverse ? (bg ?? T.surface) : fg,
    ...(r.inverse ? { backgroundColor: fg } : bg ? { backgroundColor: bg } : {}),
    ...(r.bold ? { fontWeight: "700" as const } : {}),
    ...(r.italic ? { fontStyle: "italic" as const } : {}),
    ...(r.dim ? { opacity: 0.6 } : {}),
  };
}

const st = StyleSheet.create({
  wrap: { flex: 1, gap: 6, paddingHorizontal: 8, paddingTop: 6 },
  head: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { flex: 1, fontFamily: MONO, fontSize: 13, color: T.text, fontWeight: "600" },
  screen: { flex: 1, backgroundColor: T.surface, borderRadius: 8, padding: 4, overflow: "hidden" },
  row: { fontFamily: MONO, fontSize: RUN_FONT, lineHeight: RUN_CELL.h, color: T.text },
  link: { padding: 8, backgroundColor: T.surface, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: T.accent },
  key: { paddingHorizontal: 12, paddingVertical: 8, backgroundColor: T.surfaceAlt, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: T.border },
  keyText: { fontFamily: MONO, fontSize: 14, color: T.text },
  input: { flexDirection: "row", gap: 6, alignItems: "center" },
  line: { flex: 1, fontFamily: MONO, fontSize: 15, color: T.text, backgroundColor: T.surface, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: T.border, paddingHorizontal: 10, paddingVertical: 8 },
  btn: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: T.border, backgroundColor: T.surfaceAlt },
  btnText: { color: T.text, fontSize: 14 },
});
