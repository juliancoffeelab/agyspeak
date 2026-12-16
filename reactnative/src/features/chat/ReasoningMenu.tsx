import { useRef } from "react";
import { Pressable, StyleSheet, Text, type HostInstance } from "react-native";
import Check from "lucide-react-native/icons/check";
import Lightbulb from "lucide-react-native/icons/lightbulb";
import LightbulbOff from "lucide-react-native/icons/lightbulb-off";
import { Popover, type Anchor } from "../../ui/Popover";
import { useColors, type ChatColors } from "../../ui/theme";
import {
  OFF,
  ON,
  reasoningLevels,
  type Level,
  type Reasoning,
} from "../../providers/openrouter/reasoning";

// Each level's name and its lightbulb's colour, warmer as it reasons more.
// The off level, "none" as saved and sent, reads "Off".
const LEVELS: Record<Level, { name: string; glow: keyof ChatColors }> = {
  max: { name: "Max", glow: "glowMax" },
  xhigh: { name: "XHigh", glow: "glowXHigh" },
  high: { name: "High", glow: "glowHigh" },
  medium: { name: "Medium", glow: "glowMedium" },
  low: { name: "Low", glow: "muted" },
  minimal: { name: "Minimal", glow: "muted" },
  none: { name: "Off", glow: "muted" },
  on: { name: "On", glow: "glowMedium" },
};

// The reasoning a chat's replies get: the level in use, or, with no choice,
// whether the model reasons at all, in the toggle's words.
function mode(reasoning: Reasoning, level: Level | null): Level {
  if (level !== null) return level;
  return reasoning.kind === "fixed" ? ON : OFF;
}

// A level's lightbulb: dimmed while it reasons not at all, or crossed out
// for a model that doesn't reason.
function Bulb({ level, crossed }: { level: Level; crossed: boolean }) {
  const colors = useColors();
  const Icon = crossed ? LightbulbOff : Lightbulb;
  return (
    <Icon
      size={17}
      strokeWidth={2}
      color={colors[LEVELS[level].glow]}
      style={{ opacity: level === OFF && !crossed ? DIMMED : 1 }}
    />
  );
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
  level: Level | null;
  blocked: boolean;
  expanded: boolean;
  // Pressed, with where the pill is, for the menu it opens.
  onPress: (anchor: Anchor) => void;
}) {
  const colors = useColors();
  const ref = useRef<HostInstance>(null);
  const shown = mode(reasoning, level);
  const name = LEVELS[shown].name;
  const disabled = level === null || blocked;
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
      <Bulb level={shown} crossed={reasoning.kind === "none"} />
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
  level: Level | null;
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
          accessibilityLabel={LEVELS[item].name}
          accessibilityState={{ selected: item === level }}
          style={({ pressed }) => [
            styles.action,
            { backgroundColor: pressed ? colors.bubble : undefined },
          ]}
          onPress={() => onChoose(item)}
        >
          <Bulb level={item} crossed={false} />
          <Text style={[styles.label, { color: colors.text }]}>
            {LEVELS[item].name}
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
  name: {
    fontSize: 14,
    lineHeight: 18,
    includeFontPadding: false,
  },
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
