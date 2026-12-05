/**
 * The question before an action link runs (#277).
 *
 * A tap on a link is the reader's act, and it is not the answer: the words are
 * `actionPrompt`'s, so the terminal, the page and this app ask one question.
 * Nothing runs until the reader presses Run.
 */
import { Alert } from "react-native";
import { actionPrompt, type LiveAction } from "@covey/client";

export function askAction(machineName: string | undefined, action: LiveAction | undefined, run: () => void): void {
  if (!action) return;
  const q = actionPrompt(action, machineName ?? "this machine");
  Alert.alert(q.title, q.detail, [
    { text: "Cancel", style: "cancel" },
    { text: "Run", onPress: run },
  ]);
}
