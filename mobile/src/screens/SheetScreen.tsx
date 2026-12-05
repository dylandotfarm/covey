/**
 * A settings sheet (issue #168).
 *
 * What the sheet *says* is `@covey/web`'s: `sheetRows`, `sheetChoices`,
 * `sheetTitle`, `sheetNote`, all pure and node-tested and read by the page too.
 * What a choice *means* is `sheet.ts`, because a command is the one thing a
 * client must say for itself. This file only paints.
 *
 * It is a screen, not a layer over another one. On the page the sheet is not a
 * route yet and has a known bug because of it: the sheet has pages of its own, so
 * back inside it means more than one thing. Here the stack holds the pages, so
 * back means one thing — go up a page, and out of the sheet from the top.
 */
import { useCallback, useState } from "react";
import { Alert, Pressable, ScrollView, Text, View } from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import {
  sheetChoices, sheetMachine, sheetNote, sheetRows, sheetThread, sheetTitle, viewRowNumber,
} from "@covey/web";
import { store } from "../store";
import { decisionField, decisionFieldCommand, decisionFieldPage, type DecisionField } from "../sheet";
import { Icon } from "../Icon";
import { useStore } from "../useStore";
import { SIZE, T } from "../theme";
import { Row, S, useContentInsets } from "../ui";
import { FieldForm } from "./FieldForm";
import type { Routes } from "../nav";

type Props = NativeStackScreenProps<Routes, "Sheet">;

export function SheetScreen({ route, navigation }: Props) {
  useStore();
  const { target } = route.params;
  /**
   * Which page of the sheet is open. `""` is the list of settings.
   *
   * `rename` is this client's own page and is not one `sheetChoices` knows: the
   * page asks with `prompt()`, and React Native has no such thing on Android —
   * `Alert.prompt` is iOS only, so a rename there would silently do nothing.
   * Android is this client's platform, so the rename is a page with a field.
   */
  const [page, setPage] = useState("");
  const [rename, setRename] = useState("");
  const insets = useContentInsets();
  const sheet = { target, page };
  const s = store.state;

  const renaming = page === "rename";
  const fielding = page === "field";
  const rows = sheetRows(s, sheet);
  const custom = renaming || fielding;
  const choices = !custom && page ? sheetChoices(s, sheet) : [];
  const title = renaming ? "Rename conversation" : fielding ? "Decision model" : sheetTitle(s, sheet);
  const note = custom ? "" : sheetNote(s, sheet);

  const back = useCallback(() => {
    // Up a page first, out of the sheet only from the top. The stack would
    // otherwise shut the whole sheet on the first gesture.
    if (page) setPage("");
    else navigation.goBack();
  }, [page, navigation]);

  // The decision model's text fields: a page with one field, which hides the key.
  const [field, setField] = useState<DecisionField | null>(null);
  const [text, setText] = useState("");
  const decisions = target.kind === "machine" ? s.machines.get(target.machine)?.info?.settings?.decisions : undefined;
  const fieldPage = field && decisionFieldPage(field, decisions);

  const act = (id: string) => {
    const f = decisionField(id);
    if (target.kind === "machine" && f) { setField(f); setText(decisionFieldPage(f, decisions).initial); setPage("field"); return; }
    if (target.kind !== "thread") return;
    const { machine, threadId } = target;

    // A row that opens an issue or a pull request (#115). It needs no client:
    // the item screen reads the item itself.
    const number = viewRowNumber(id);
    if (number !== null) {
      const projectId = s.machines.get(machine)?.threads.get(threadId)?.projectId;
      if (!projectId) return;
      navigation.replace("Item", { machine, projectId, number });
      return;
    }

    if (id === "rename") {
      setRename(sheetThread(s, sheet)?.title ?? "");
      setPage("rename");
      return;
    }

    if (id === "archive") {
      Alert.alert("Archive this conversation?", "It leaves the list; the TUI brings it back.", [
        { text: "Keep", style: "cancel" },
        {
          text: "Archive",
          style: "destructive",
          onPress: () => {
            store.archiveThread(machine, threadId);
            // Nothing is left on screen to archive, so the list comes back.
            navigation.navigate("List");
          },
        },
      ]);
    }
  };

  const choose = (id: string) => {
    // Turning the web server off on a machine takes the phone's *page* with it.
    // This app keeps working: it is not served by that daemon. Say so rather
    // than refuse, because on the page this row is hidden for a reason that does
    // not apply here.
    if (target.kind === "machine" && page === "web" && id === "off") {
      const name = sheetMachine(s, sheet)?.name ?? "that machine";
      Alert.alert(
        `Stop the web server on ${name}?`,
        "The browser client stops being served from there. This app does not need it.",
        [
          { text: "Keep it on", style: "cancel" },
          { text: "Stop it", style: "destructive", onPress: () => { store.sheetChoose(target, page, id); navigation.goBack(); } },
        ],
      );
      return;
    }
    store.sheetChoose(target, page, id);
    navigation.goBack();
  };

  return (
    <View style={[S.screen, { backgroundColor: T.bg }]}>
      <View style={[S.bar, { paddingLeft: 14 + insets.left, paddingRight: 14 + insets.right }]}>
        <Pressable onPress={back} hitSlop={10} accessibilityLabel={page ? "Back" : "Close"}>
          <Text style={{ color: T.accent, fontSize: SIZE.body }}>{page ? "‹ Back" : "Close"}</Text>
        </Pressable>
        <Text style={[S.barTitle, { flex: 1, textAlign: "center" }]} numberOfLines={1}>{title}</Text>
        {/* Balances the control on the left so the title stays centred. */}
        <View style={{ width: 52 }} />
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 32 + insets.bottom, paddingLeft: insets.left, paddingRight: insets.right }}>
        {note ? <Text style={[S.subtle, { paddingHorizontal: 16, paddingVertical: 10 }]}>{note}</Text> : null}

        {fielding && fieldPage ? (
          <FieldForm
            title={fieldPage.title} value={text} onChange={setText} secure={fieldPage.secure} saveLabel="Save" onCancel={back}
            onSave={() => {
              const cmd = target.kind === "machine" && field ? decisionFieldCommand(field, text, decisions) : null;
              if (cmd && target.kind === "machine") store.machineCommand(target.machine, cmd);
              navigation.goBack();
            }}
          />
        ) : renaming ? (
          <FieldForm
            placeholder="A name for this conversation" value={rename} onChange={setRename} saveLabel="Rename" onCancel={back}
            onSave={() => {
              if (target.kind !== "thread") return;
              const next = rename.trim();
              const now = sheetThread(s, sheet)?.title ?? "";
              // Nothing to send when the name did not change.
              if (next && next !== now) store.renameThread(target.machine, target.threadId, next);
              navigation.goBack();
            }}
          />
        ) : page ? (
          <View style={S.card}>
            {choices.map((c, i) => (
              <Row key={c.id} first={i === 0} onPress={() => choose(c.id)}>
                <View style={S.grow}>
                  <Text style={S.title}>{c.label}</Text>
                  {c.hint ? <Text style={S.subtle}>{c.hint}</Text> : null}
                </View>
                {c.current ? <Icon name="tick" size={20} colour={T.accent} /> : null}
              </Row>
            ))}
          </View>
        ) : (
          <View style={S.card}>
            {rows.map((r, i) => (
              <Row key={r.id} first={i === 0} onPress={() => (r.choices ? setPage(r.id) : act(r.id))}>
                <Text style={[S.title, r.tone === "danger" ? { color: T.danger } : null, S.grow]}>{r.label}</Text>
                {r.value ? <Text style={S.muted}>{r.value}</Text> : null}
                {r.choices ? <Icon name="chevron" size={20} colour={T.faint} /> : null}
              </Row>
            ))}
            {rows.length === 0 ? (
              <Row first><Text style={S.muted}>That machine is not connected.</Text></Row>
            ) : null}
          </View>
        )}
      </ScrollView>
    </View>
  );
}
