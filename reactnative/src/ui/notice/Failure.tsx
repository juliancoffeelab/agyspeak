import { useState, type ComponentType, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import Bug from "lucide-react-native/icons/bug";
import Check from "lucide-react-native/icons/check";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import Copy from "lucide-react-native/icons/copy";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Trash from "lucide-react-native/icons/trash";
import X from "lucide-react-native/icons/x";

import { failureDetails } from "./details";
import { useColors } from "../theme";

// What a refusal was decided from: limits, sizes, the model.
export type Facts = Readonly<Record<string, string | number>>;

// What is behind a failure. There is always something, and it says which.
export type Behind =
  | { kind: "thrown"; cause: Error }
  | { kind: "refused"; reason: string; facts: Facts };

type Icon = ComponentType<{ size: number; color: string }>;

// A failure where it happened, as one card in the danger colour: what went
// wrong, then what its children add, in order: a line on what it means
// (`Hint`), first, and the actions the caller can do. The bug after them
// opens what is behind it in full, which can be copied from there. The card
// has no outer margin; the region it sits in pads it like its other content.
export function Failure({
  message,
  behind,
  children,
}: {
  message: string;
  behind: Behind;
  children?: ReactNode;
}) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const details = failureDetails(behind);
  return (
    <View
      style={[
        styles.card,
        { borderColor: colors.danger, backgroundColor: colors.surface },
      ]}
    >
      <View style={styles.heading}>
        <CircleAlert size={20} color={colors.danger} />
        <Text
          accessibilityRole="alert"
          style={[styles.message, { color: colors.text }]}
        >
          {message}
        </Text>
      </View>
      {/* A hint takes a line of its own; the actions wrap after it. */}
      <View style={styles.actions}>
        {children}
        <Button
          icon={Bug}
          label={open ? "Hide details" : "Show details"}
          expanded={open}
          onPress={() => setOpen((value) => !value)}
        />
      </View>
      {open && (
        <View style={[styles.box, { borderColor: colors.line }]}>
          <ScrollView style={styles.scroll} nestedScrollEnabled>
            <Text selectable style={[styles.text, { color: colors.muted }]}>
              {details}
            </Text>
          </ScrollView>
          <View style={[styles.copy, { borderTopColor: colors.line }]}>
            <Button
              icon={copied ? Check : Copy}
              label={copied ? "Details copied" : "Copy details"}
              expanded={null}
              onPress={() => {
                void Clipboard.setStringAsync(details).then(() =>
                  setCopied(true),
                );
              }}
            />
          </View>
        </View>
      )}
    </View>
  );
}

// What the failure means for the person, usually that their data is safe.
function Hint({ children }: { children: string }) {
  const colors = useColors();
  return <Text style={[styles.hint, { color: colors.muted }]}>{children}</Text>;
}
function Retry({ onPress }: { onPress: () => void }) {
  return (
    <Button
      icon={RotateCw}
      label="Try again"
      expanded={null}
      onPress={onPress}
    />
  );
}
// Gives up what failed, losing it: a failed reply.
function Discard({ onPress }: { onPress: () => void }) {
  return (
    <Button icon={Trash} label="Discard" expanded={null} onPress={onPress} />
  );
}
// Puts the failure away; nothing is lost.
function Close({ onPress }: { onPress: () => void }) {
  return <Button icon={X} label="Close" expanded={null} onPress={onPress} />;
}
function Action({
  icon,
  label,
  onPress,
}: {
  icon: Icon;
  label: string;
  onPress: () => void;
}) {
  return <Button icon={icon} label={label} expanded={null} onPress={onPress} />;
}
Failure.Hint = Hint;
Failure.Retry = Retry;
Failure.Discard = Discard;
Failure.Close = Close;
Failure.Action = Action;

function Button({
  icon: Shown,
  label,
  expanded,
  onPress,
}: {
  icon: Icon;
  label: string;
  // Whether what it opens is open; null for an action that opens nothing.
  expanded: boolean | null;
  onPress: () => void;
}) {
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={expanded === null ? undefined : { expanded }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        {
          backgroundColor:
            expanded === true || pressed ? colors.bubble : undefined,
        },
      ]}
    >
      <Shown size={20} color={colors.text} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 14,
    paddingTop: 14,
    paddingHorizontal: 14,
    paddingBottom: 6,
    gap: 6,
  },
  heading: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  message: { flex: 1, fontSize: 15, lineHeight: 20, fontWeight: "600" },
  // The row reaches past the card's padding (below), and the hint back in.
  hint: { width: "100%", paddingLeft: 12, fontSize: 14, lineHeight: 21 },
  // The touch areas are larger than the icons, which line up with the text.
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    rowGap: 6,
    columnGap: 4,
    marginLeft: -12,
  },
  action: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
  },
  box: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    marginBottom: 8,
  },
  scroll: { maxHeight: 280, padding: 12 },
  copy: {
    alignItems: "flex-end",
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  text: {
    fontSize: 12,
    lineHeight: 17,
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
  },
});
