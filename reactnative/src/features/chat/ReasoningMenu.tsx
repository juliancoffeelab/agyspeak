import { useRef } from "react";
import { Pressable, StyleSheet, Text, type HostInstance } from "react-native";
import Check from "lucide-react-native/icons/check";
import Lightbulb from "lucide-react-native/icons/lightbulb";
import LightbulbOff from "lucide-react-native/icons/lightbulb-off";
import { Popover, type Anchor } from "../../ui/Popover";
import { useColors } from "../../ui/theme";
import {
  OFF,
  ON,
  reasoningLevels,
  type Reasoning,
} from "../../providers/openrouter/reasoning";

// The off level, "none" as saved and sent, reads "off"; every other level
// reads as the catalog spells it, a toggled model's "on" among them.
const OFF_NAME = "off";
function levelName(level: string): string {
  return level === OFF ? OFF_NAME : level;
}

// The reasoning a chat's replies get: the level in use, or, with no choice,
// whether the model reasons at all, in the toggle's words.
function modeName(reasoning: Reasoning, level: string | null): string {
  if (level !== null) return levelName(level);
  return levelName(reasoning.kind === "fixed" ? ON : OFF);
}

// The chat's reasoning: a lightbulb, lit while the model reasons, and its
// mode. A model that doesn't reason shows it crossed out, and one that
// always does shows it lit; neither offers a choice.
export function ReasoningPill({
  reasoning,
  level,
  blocked,
  expanded,
  onPress,
}: {
  reasoning: Reasoning;
  // The level the chat's replies ask for; null when there is no choice.
  level: string | null;
  blocked: boolean;
  expanded: boolean;
  // Pressed, with where the pill is, for the menu it opens.
  onPress: (anchor: Anchor) => void;
}) {
  const colors = useColors();
  const ref = useRef<HostInstance>(null);
  const name = modeName(reasoning, level);
  const disabled = level === null || blocked;
  const Icon = reasoning.kind === "none" ? LightbulbOff : Lightbulb;
  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel="Reasoning level"
      accessibilityValue={{ text: name }}
      accessibilityState={{ disabled, expanded }}
      disabled={disabled}
      onPress={() =>
        ref.current?.measureInWindow((x, y, width, height) =>
          onPress({ x, y, width, height }),
        )
      }
      style={({ pressed }) => [
        styles.pill,
        {
          borderColor: colors.line,
          opacity: blocked ? 0.35 : pressed ? 0.6 : 1,
        },
      ]}
    >
      <Icon
        size={17}
        strokeWidth={2}
        color={colors.muted}
        style={{ opacity: level === OFF ? DIMMED : 1 }}
      />
      <Text numberOfLines={1} style={[styles.name, { color: colors.muted }]}>
        {name}
      </Text>
    </Pressable>
  );
}

// The levels a chat's model offers, highest first, the one in use marked, as
// a card by the pill; it leaves the keyboard as it is.
export function ReasoningMenu({
  anchor,
  reasoning,
  level,
  onClose,
  onChoose,
}: {
  anchor: Anchor;
  reasoning: Reasoning;
  level: string | null;
  onClose: () => void;
  onChoose: (level: string) => void;
}) {
  const colors = useColors();
  return (
    <Popover
      anchor={anchor}
      keyboard="keep"
      closeLabel="Close reasoning levels"
      onClose={onClose}
    >
      {reasoningLevels(reasoning).map((item) => (
        <Pressable
          key={item}
          accessibilityRole="button"
          accessibilityLabel={levelName(item)}
          accessibilityState={{ selected: item === level }}
          style={({ pressed }) => [
            styles.action,
            { backgroundColor: pressed ? colors.bubble : undefined },
          ]}
          onPress={() => onChoose(item)}
        >
          <Text style={[styles.label, { color: colors.text }]}>
            {levelName(item)}
          </Text>
          {item === level && <Check size={18} color={colors.text} />}
        </Pressable>
      ))}
    </Popover>
  );
}

// A lightbulb while the chosen level reasons not at all.
const DIMMED = 0.4;

const styles = StyleSheet.create({
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 34,
    paddingLeft: 11,
    paddingRight: 13,
    borderWidth: 1,
    borderRadius: 17,
    flexShrink: 1,
    minWidth: 0,
  },
  name: { fontSize: 14, lineHeight: 18, includeFontPadding: false },
  // As a popover's own actions are.
  action: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 48,
    paddingHorizontal: 14,
  },
  label: { flex: 1, fontSize: 15 },
});
