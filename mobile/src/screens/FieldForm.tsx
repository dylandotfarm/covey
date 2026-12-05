/**
 * One text field with Cancel and a save button, for a page of the settings
 * sheet: the rename of a conversation and the decision model's text fields (#206).
 * It only paints; what Save does is the sheet's.
 */
import { Pressable, Text, TextInput, View } from "react-native";
import { SIZE, T } from "../theme";
import { S } from "../ui";

interface Props {
  title?: string;
  placeholder?: string;
  value: string;
  onChange: (text: string) => void;
  /** Hide what is typed: a key. */
  secure?: boolean;
  saveLabel: string;
  onCancel: () => void;
  onSave: () => void;
}

export function FieldForm({ title, placeholder, value, onChange, secure, saveLabel, onCancel, onSave }: Props) {
  const ready = value.trim() !== "";
  return (
    <View style={{ gap: 12, padding: 12 }}>
      {title ? <Text style={S.subtle}>{title}</Text> : null}
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={T.faint}
        autoFocus
        autoCapitalize={secure ? "none" : undefined}
        autoCorrect={secure ? false : undefined}
        secureTextEntry={secure}
        style={{ color: T.text, fontSize: SIZE.body, backgroundColor: T.surface, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11 }}
      />
      <View style={{ flexDirection: "row", gap: 10 }}>
        <View style={S.grow} />
        <Pressable onPress={onCancel} style={{ paddingHorizontal: 14, paddingVertical: 10 }}>
          <Text style={{ color: T.muted, fontSize: SIZE.body }}>Cancel</Text>
        </Pressable>
        <Pressable
          onPress={onSave}
          disabled={!ready}
          style={{ backgroundColor: T.accent, opacity: ready ? 1 : 0.4, borderRadius: 10, paddingHorizontal: 16, paddingVertical: 10 }}
        >
          <Text style={{ color: "#ffffff", fontSize: SIZE.body, fontWeight: "600" }}>{saveLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}
