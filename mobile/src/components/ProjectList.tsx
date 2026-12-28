/**
 * The projects of one fleet, and their conversations (issue #168).
 *
 * `projectRows` in `@covey/web` decides what a row is and what order the rows come
 * in — a repository on one base branch, wherever it is checked out, with two
 * machines holding the same repository on the same base folded into one row. That
 * is shared with the page on purpose: `projectPool` is what makes two projects
 * one row, and keying it anywhere else would start a thread from the wrong commit.
 *
 * It takes a fleet, because a fleet is a real line and not a heading: two
 * machines pool a repository only when they are in one fleet. With one
 * fleet this *is* the home screen; with more than one the home screen is the
 * list of fleets and this is what a tap on one opens.
 *
 * A row is one target (#115). The chips are text, and a hold opens the
 * conversation's sheet — a thumb aimed at a row must not hit a chip inside it.
 */
import { useCallback, useState, type ReactElement } from "react";
import { FlatList, Pressable, RefreshControl, Text, View } from "react-native";
import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { threadIsBusy } from "@covey/protocol";
import {
  chatTone, emptyProjects, projectScope, openHomes, projectRows, relTime, threadRefs, threadStatusLabel, threadTone,
  type ChatAt, type ProjectRow, type ThreadRef,
} from "@covey/web";
import { store } from "../store";
import { useStore } from "../useStore";
import { T, TONE } from "../theme";
import { Dot, Empty, Pill, Row, S, useContentInsets } from "../ui";
import { Icon } from "../Icon";
import { ChatChooser } from "./ChatTitle";
import { SwipeRow } from "./SwipeRow";
import type { Routes } from "../nav";

export function ProjectList({ fleet, header }: {
  /** The fleet to show, or undefined for every project of every fleet. */
  fleet?: string;
  /** The row above the list, which is the home screen's way to the settings. */
  header?: ReactElement | null;
}) {
  useStore();
  /*
    This is not a screen, so it has no screen props: the hook is how a
    component below one reaches the stack, and naming the parameter list here
    is what keeps `navigate` checked.
  */
  const navigation = useNavigation<NavigationProp<Routes>>();
  /**
   * The one row slid open, if any. The list holds it rather than the rows, so
   * opening a second shuts the first — the page keeps the same rule, and two
   * open rows is two Archive buttons a thumb can reach by accident.
   */
  const [swiped, setSwiped] = useState<string | null>(null);
  // A camera punch is inside the screen on Android 15 and later, and on a
  // Razr's cover display it is inside the only screen there is.
  const insets = useContentInsets();
  const s = store.state;
  const rows = projectRows(s, fleet);

  const openThread = useCallback((t: ThreadRef) => {
    setSwiped(null);
    navigation.navigate("Thread", { machine: t.machine, threadId: t.thread.id });
  }, [navigation]);

  const newThread = useCallback((row: ProjectRow) => {
    const homes = openHomes(row);
    if (homes.length === 0) return;
    // More than one machine can hold this project, so the reader picks. One and
    // there is nothing to ask.
    if (homes.length > 1) { store.chooseMachine(row.key); return; }
    const home = homes[0]!;
    const threadId = store.newThread(home.machine, home.project.id);
    navigation.navigate("Thread", { machine: home.machine, threadId });
  }, [navigation]);

  return (
    <FlatList
      data={rows}
      keyExtractor={(r) => r.key}
      refreshControl={<RefreshControl refreshing={false} onRefresh={store.retry} tintColor={T.accent} />}
      // A row left open while the list scrolls is an Archive button a thumb
      // meets by accident somewhere else entirely.
      onScrollBeginDrag={() => setSwiped(null)}
      ListHeaderComponent={header}
      // Never a flat "no projects": the banner above this list speaks for the
      // primary machine, which inside a fleet is very often not one of that
      // fleet's own — so a fleet whose machine is asleep would read as a fleet
      // with nothing in it. `emptyProjects` holds that sentence.
      ListEmptyComponent={<Empty {...emptyProjects(s, fleet)} />}
      renderItem={({ item: row }) => {
        const folded = s.folded.has(row.key);
        const homes = openHomes(row);
        const choosing = s.choosing === row.key;
        return (
          <View style={S.card}>
            <ProjectHead row={row} folded={folded} onTouch={() => setSwiped(null)} onNew={() => newThread(row)} />
            <ChatChooser at={`project:${row.key}`} />

            {choosing ? (
              <View style={{ backgroundColor: T.surfaceAlt, paddingVertical: 4 }}>
                <Text style={[S.subtle, { paddingHorizontal: 14, paddingVertical: 4 }]}>Start it on…</Text>
                {homes.map((h) => (
                  <Row
                    key={h.machine}
                    onPress={() => {
                      const threadId = store.newThread(h.machine, h.project.id);
                      navigation.navigate("Thread", { machine: h.machine, threadId });
                    }}
                  >
                    <Text style={S.title}>{h.machineName}</Text>
                  </Row>
                ))}
              </View>
            ) : null}

            {folded ? null : row.threads.map((t) => {
              const tone = threadTone(t.thread);
              const refs = threadRefs(t.thread);
              const key = `${t.machine}:${t.thread.id}`;
              return (
                <SwipeRow
                  key={key}
                  open={swiped === key}
                  onOpen={() => setSwiped(key)}
                  onClose={() => setSwiped((k) => (k === key ? null : k))}
                  onPress={() => openThread(t)}
                  // A hold is the way to this conversation's settings (#115),
                  // because the chips on the row are text and not targets.
                  onLongPress={() => navigation.navigate("Sheet", { target: { kind: "thread", machine: t.machine, threadId: t.thread.id } })}
                  action={{
                    label: "Archive",
                    onPress: () => {
                      setSwiped(null);
                      store.archiveThread(t.machine, t.thread.id);
                    },
                  }}
                >
                  <Dot colour={TONE[tone]} />
                  <View style={S.grow}>
                    {/* A thread asleep on a timer steps back, the way its row
                        does in the terminal and on the page: there is nothing
                        in it to read until covey wakes it. */}
                    <Text style={[S.title, tone === "timer" ? { color: T.subtle } : null]} numberOfLines={1}>{t.thread.title || "Untitled"}</Text>
                    <Text style={S.subtle} numberOfLines={1}>
                      {threadStatusLabel(t.thread)}
                      {refs.length ? ` · ${refs.map((r) => r.label).join(" ")}` : ""}
                      {row.homes.length > 1 ? ` · ${t.machineName}` : ""}
                    </Text>
                  </View>
                  {threadIsBusy(t.thread) ? null : (
                    <Text style={{ color: T.faint, fontSize: 10 }}>{relTime(t.thread.lastMessageAt ?? t.thread.updatedAt)}</Text>
                  )}
                </SwipeRow>
              );
            })}
          </View>
        );
      }}
      contentContainerStyle={{ paddingBottom: 28 + insets.bottom, paddingLeft: insets.left, paddingRight: insets.right }}
    />
  );
}

/**
 * The head of a project: a tap on it opens the project's chat, the caret
 * folds the threads, and the plus starts a thread. The caret is a target of
 * its own with room around it, because it stands inside the larger one.
 */
function ProjectHead({ row, folded, onTouch, onNew }: { row: ProjectRow; folded: boolean; onTouch: () => void; onNew: () => void }) {
  const navigation = useNavigation<NavigationProp<Routes>>();
  const at: ChatAt = `project:${row.key}`;
  const tone = chatTone(store.state, projectScope(row));
  const fold = () => { onTouch(); store.toggleFold(row.key); };
  const open = () => { onTouch(); store.openChat((machine, threadId) => navigation.navigate("Thread", { machine, threadId }), at); };
  return (
    <Row first onPress={row.homes.length ? open : fold}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${folded ? "Unfold" : "Fold"} ${row.title}`} onPress={fold} hitSlop={14} style={{ paddingRight: 4 }}>
        <Icon name={folded ? "shut" : "open"} size={17} colour={T.faint} />
      </Pressable>
      {tone ? <Dot colour={TONE[tone]} /> : null}
      <View style={S.grow}>
        <Text style={[S.title, { fontWeight: "600" }]} numberOfLines={1}>{row.title}</Text>
        <Text style={S.subtle} numberOfLines={1}>
          {/* The base branch, because two rows of one repository differ
              only by it and the reader must see which base a thread
              starts from. */}
          {row.base ?? "default branch"}
          {row.homes.length > 1 ? ` · ${row.homes.length} machines` : ""}
        </Text>
      </View>
      {row.waiting > 0 ? <Pill text={`${row.waiting} waiting`} colour={T.awaiting} /> : null}
      {row.active > 0 ? <Pill text={`${row.active} busy`} colour={T.working} /> : null}
      {openHomes(row).length > 0 ? (
        <Pressable onPress={onNew} hitSlop={10} style={{ paddingHorizontal: 6 }}>
          <Icon name="add" size={24} colour={T.accent} />
        </Pressable>
      ) : null}
    </Row>
  );
}
