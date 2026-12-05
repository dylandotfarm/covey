/**
 * One panel in its boundary (#249). Split from `PanelSlot` so that it imports
 * the store and no other module with side effects: a node test bundles this file
 * with `react-native-web` and runs it under React Native's globals.
 */
import { Component, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { PanelBox } from "@covey/client";
import { loadPanels, unpaintable, type PanelLoad } from "./panelLoader";
import { SIZE, T } from "./theme";

/** A message in the panel's own box. */
export function PanelFault({ text }: { text: string }) {
  return (
    <View style={{ backgroundColor: T.surface, borderRadius: 12, marginHorizontal: 12, marginTop: 10, padding: 10 }}>
      <Text style={{ color: T.danger, fontSize: SIZE.small }}>{text}</Text>
    </View>
  );
}

interface GuardState { error: string | null }

/** Catches what painting one panel throws. It renders the box's own sentence and nothing else. */
export class PanelGuard extends Component<{ title: string; children: ReactNode }, GuardState> {
  override state: GuardState = { error: null };
  static getDerivedStateFromError(e: unknown): GuardState { return { error: e instanceof Error ? e.message : String(e) }; }
  override render(): ReactNode {
    return this.state.error === null ? this.props.children : <PanelFault text={unpaintable(this.props.title, this.state.error)} />;
  }
}

let loaded: PanelLoad | null = null;
/** The painter, loaded once when it loads; a failure is tried again at the next paint, so a fix that arrives over the air is picked up. */
function painter(load: () => PanelLoad): PanelLoad {
  if (loaded?.ok) return loaded;
  const r = load();
  if (r.ok) loaded = r;
  return r;
}

/** One box: the loaded painter inside a boundary, or the reason it did not load. */
export function PanelBoxView({ box, load = loadPanels }: { box: PanelBox; load?: () => PanelLoad }) {
  const p = painter(load);
  if (!p.ok) return <PanelFault text={unpaintable(box.title, p.error)} />;
  const Card = p.PanelCard;
  return <PanelGuard title={box.title}><Card box={box} /></PanelGuard>;
}
