/**
 * One panel painted with React Native primitives (#249). Loaded lazily by
 * `PanelSlot` through `panelLoader`: nothing that runs at start imports it.
 *
 * It paints a `PanelBox` and decides nothing. The notice is inside the box,
 * red for a failure, because a panel that failed and says it elsewhere is an
 * empty box with a sentence somewhere else (#132).
 */
import { Linking, Pressable, Text, View } from "react-native";
import type { PanelLine, PanelBox } from "@covey/client";
import { SIZE, T } from "./theme";

const DOT = { ok: T.success, warn: T.warning, error: T.danger, idle: T.faint } as const;

function Line({ line }: { line: PanelLine }) {
  const label = line.label ? <Text style={{ color: T.subtle, fontSize: SIZE.small, minWidth: 64 }} numberOfLines={1}>{line.label}:</Text> : null;
  const open = line.link ? () => void Linking.openURL(line.link!.url).catch(() => {}) : undefined;
  return (
    <Pressable disabled={!open} onPress={open} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2 }}>
      {label}
      {line.kind === "status" ? <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: DOT[line.tone ?? "idle"] }} /> : null}
      {line.kind === "meter" ? (
        <View style={{ width: 72, height: 6, borderRadius: 3, backgroundColor: T.surfaceAlt, overflow: "hidden" }}>
          <View style={{ width: `${Math.round((line.fraction ?? 0) * 100)}%`, height: 6, backgroundColor: T.accent }} />
        </View>
      ) : null}
      <Text style={{ color: line.link ? T.accent : T.text, fontSize: SIZE.small, flexShrink: 1 }} numberOfLines={2}>{line.text}</Text>
    </Pressable>
  );
}

export function PanelCard({ box }: { box: PanelBox }) {
  return (
    <View style={{ backgroundColor: T.surface, borderRadius: 12, marginHorizontal: 12, marginTop: 10, padding: 10, gap: 2 }}>
      <Text style={{ color: T.muted, fontSize: SIZE.small, fontWeight: "600" }} numberOfLines={1}>{box.title}</Text>
      {box.lines.map((l, i) => <Line key={i} line={l} />)}
      {box.notice ? <Text style={{ color: box.tone === "error" ? T.danger : T.subtle, fontSize: SIZE.small }}>{box.notice}</Text> : null}
    </View>
  );
}
