/**
 * The covey title, and the way into the covey chat (#247).
 *
 * The list screen's header says "covey", and a tap on it opens the fleet's
 * chat: the thread where the reader talks to covey about covey as a whole. The
 * rule for which machine to ask is `chatTarget` in `@covey/client`, so the
 * phone opens the conversation the terminal and the page open. With several
 * machines and no chat yet, the reader picks one in `ChatChooser`, under the
 * header, because the chat's files and its admin tier stay where it starts.
 */
import { Pressable, Text, View } from "react-native";
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { CHAT_CHOOSING, chatFleet, chatMachines, chatThread, threadTone } from "@covey/web";
import { chatTarget } from "@covey/client";
import { store } from "../store";
import { useStore } from "../useStore";
import { T, TONE } from "../theme";
import { Dot, Row, S } from "../ui";
import type { Routes } from "../nav";

/** The header title: a dot while the chat has something to say, and the word. */
export function ChatTitle() {
  useStore();
  const navigation = useNavigation<NavigationProp<Routes>>();
  const held = chatThread(store.state);
  const tone = held ? threadTone(held.thread) : "idle";
  const quiet = tone === "idle" || tone === "done";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Open the covey chat"
      hitSlop={10}
      onPress={() => store.openChat((machine, threadId) => navigation.navigate("Thread", { machine, threadId }))}
      style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
    >
      {quiet ? null : <Dot colour={TONE[tone]} />}
      <Text style={{ color: T.text, fontSize: 16, fontWeight: "600" }}>covey</Text>
    </Pressable>
  );
}

/** The list screen's header: its title is the way into the covey chat. */
export const LIST_OPTIONS = { title: "covey", headerTitle: () => <ChatTitle /> };

/** Which machine the chat starts on, while the reader is choosing. */
export function ChatChooser() {
  useStore();
  const navigation = useNavigation<NavigationProp<Routes>>();
  const s = store.state;
  if (s.choosing !== CHAT_CHOOSING) return null;
  const target = chatTarget(chatMachines(s), chatFleet(s));
  if (target.kind !== "choose") return null;
  return (
    <View style={{ backgroundColor: T.surfaceAlt, paddingVertical: 4 }}>
      <Text style={[S.subtle, { paddingHorizontal: 14, paddingVertical: 4 }]}>Start the covey chat on…</Text>
      {target.keys.map((key) => (
        <Row key={key} onPress={() => store.openChat((machine, threadId) => navigation.navigate("Thread", { machine, threadId }), key)}>
          <Text style={S.title}>{s.machines.get(key)?.name ?? key}</Text>
        </Row>
      ))}
    </View>
  );
}
