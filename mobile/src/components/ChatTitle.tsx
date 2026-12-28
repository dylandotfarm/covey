/**
 * The covey title, and the way into the covey chat (#247).
 *
 * The list screen's header says "covey", and a tap on it opens the covey
 * chat: the thread where the reader talks to covey about covey as a whole. The
 * rule for which machine to ask is `chatTarget` in `@covey/client`, so the
 * phone opens the conversation the terminal and the page open. With several
 * machines and no chat yet, the reader picks one in `ChatChooser`, under the
 * header, because the chat's files and its admin tier stay where it starts.
 * A fleet and a project have a chat of their own with a smaller reach:
 * `FleetChatRow` here, and the title of a row in `ProjectList`.
 */
import { Pressable, Text, View } from "react-native";
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { chatChoice, chatScope, chatTone, type ChatAt } from "@covey/web";
import { store } from "../store";
import { useStore } from "../useStore";
import { T, TONE } from "../theme";
import { Dot, Row, S } from "../ui";
import { Icon } from "../Icon";
import type { Routes } from "../nav";

/** The header title: a dot while the chat has something to say, and the word. */
export function ChatTitle() {
  useStore();
  const navigation = useNavigation<NavigationProp<Routes>>();
  const tone = chatTone(store.state, chatScope(store.state, "covey"));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Open the covey chat"
      hitSlop={10}
      onPress={() => store.openChat((machine, threadId) => navigation.navigate("Thread", { machine, threadId }))}
      style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
    >
      {tone ? <Dot colour={TONE[tone]} /> : null}
      <Text style={{ color: T.text, fontSize: 16, fontWeight: "600" }}>covey</Text>
    </Pressable>
  );
}

/** The list screen's header: its title is the way into the covey chat. */
export const LIST_OPTIONS = { title: "covey", headerTitle: () => <ChatTitle /> };

/** The first row of a fleet's screen: the way into the chat of that fleet. */
export function FleetChatRow({ fleet }: { fleet: string }) {
  useStore();
  const navigation = useNavigation<NavigationProp<Routes>>();
  const at: ChatAt = `fleet:${fleet}`;
  const tone = chatTone(store.state, { level: "fleet", fleet });
  return (
    <View style={S.card}>
      <Row first onPress={() => store.openChat((machine, threadId) => navigation.navigate("Thread", { machine, threadId }), at)}>
        {tone ? <Dot colour={TONE[tone]} /> : null}
        <View style={S.grow}>
          <Text style={[S.title, { fontWeight: "600" }]} numberOfLines={1}>Chat with covey about {fleet}</Text>
          <Text style={S.subtle} numberOfLines={1}>its machines, projects and threads</Text>
        </View>
        <Icon name="chevron" size={20} colour={T.faint} />
      </Row>
      <ChatChooser at={at} />
    </View>
  );
}

/** Which machine a chat starts on, while the reader is choosing. */
export function ChatChooser({ at = "covey" }: { at?: ChatAt }) {
  useStore();
  const navigation = useNavigation<NavigationProp<Routes>>();
  const s = store.state;
  const pick = chatChoice(s, at);
  if (!pick) return null;
  return (
    <View style={{ backgroundColor: T.surfaceAlt, paddingVertical: 4 }}>
      <Text style={[S.subtle, { paddingHorizontal: 14, paddingVertical: 4 }]}>{pick.title}…</Text>
      {pick.keys.map((key) => (
        <Row key={key} onPress={() => store.openChat((machine, threadId) => navigation.navigate("Thread", { machine, threadId }), at, key)}>
          <Text style={S.title}>{s.machines.get(key)?.name ?? key}</Text>
        </Row>
      ))}
    </View>
  );
}
