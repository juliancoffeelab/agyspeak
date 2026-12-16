import { useState, type ReactNode } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Overlay } from "./Overlay";
import { useKeyboardHeight } from "./Screen";
import { useColors } from "./theme";

// Where on the window a popover's button is, as `measureInWindow` reports it.
export type Anchor = { x: number; y: number; width: number; height: number };

// The room kept between the card and its button, and the window's edges.
const GAP = 4;
const EDGE = 8;
const WIDTH = 260;

// A small card next to the button that opened it: below it, or above when
// there isn't room, kept within the window and above the keyboard, which it
// `dismiss`es or `keep`s as `Overlay` does. It appears and goes at once: a
// fade shows the card's shadow through it on Android. It claims the screen
// as an overlay does: a press anywhere else or the back button closes it,
// which `closeLabel` names. Taller than the room it has, it scrolls.
export function Popover({
  anchor,
  keyboard,
  closeLabel,
  onClose,
  children,
}: {
  anchor: Anchor;
  keyboard: "dismiss" | "keep";
  closeLabel: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const raised = useKeyboardHeight();
  // The side of its button the card opens on, chosen once it has been
  // measured; until then it is unseen. Nothing measured later moves it.
  const [side, setSide] = useState<"below" | "above" | null>(null);
  // How far the keyboard was up as the card opened. Beside a keyboard it
  // keeps, its button rides that keyboard, so the card moves by as much as
  // the keyboard has since.
  const [opened] = useState(() => raised.get());
  const rides = keyboard === "keep";
  const width = Math.min(WIDTH, window.width - 2 * EDGE);
  const left = Math.max(
    insets.left + EDGE,
    Math.min(
      // Its trailing edge meets the button's, as a menu opens from it.
      anchor.x + anchor.width - width,
      window.width - insets.right - EDGE - width,
    ),
  );
  const below = anchor.y + anchor.height + GAP;
  const above = anchor.y - GAP;
  const ceiling = insets.top + EDGE;
  const floor = window.height - insets.bottom;
  // Where the card may end once the keyboard has settled: one it dismisses
  // is gone by then.
  const settled = Math.min(floor, window.height - (rides ? opened : 0)) - EDGE;
  // The room the card may take, from the window's edge to its button. The
  // card lies against the button's end of it, so no place is worked out
  // from the card's own height: that height changes with the place, by the
  // rounding to whole pixels, and a place that followed it never settled.
  // The room, the end and whether the card is seen are one render's, so
  // they change together; all that moves afterwards is the room, with the
  // keyboard.
  const top = side === "below" ? below : ceiling;
  const ride = useAnimatedStyle(() => ({
    transform: [{ translateY: rides ? opened - raised.get() : 0 }],
  }));
  return (
    <Overlay
      placement="popover"
      keyboard={keyboard}
      closeLabel={closeLabel}
      onClose={onClose}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={closeLabel}
        onPress={onClose}
        style={StyleSheet.absoluteFill}
      />
      <Animated.View
        pointerEvents="box-none"
        style={[
          styles.room,
          {
            left,
            width,
            top,
            height: (side === "above" ? above : settled) - top,
            justifyContent: side === "above" ? "flex-end" : "flex-start",
            opacity: side === null ? 0 : 1,
          },
          ride,
        ]}
      >
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          onLayout={(event) => {
            if (side !== null) return;
            const fits = below + event.nativeEvent.layout.height <= settled;
            setSide(fits ? "below" : "above");
          }}
          style={[
            styles.card,
            { backgroundColor: colors.surface, borderColor: colors.line },
          ]}
        >
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.content}
            keyboardShouldPersistTaps="handled"
            alwaysBounceVertical={false}
          >
            {children}
          </ScrollView>
        </View>
      </Animated.View>
    </Overlay>
  );
}

// A line of what the popover tells, in the muted colour, after its icon.
export function PopoverInfo({
  icon,
  label,
  children,
}: {
  icon: ReactNode;
  // What the line says, for screen readers.
  label: string;
  children: string;
}) {
  const colors = useColors();
  return (
    <View accessible accessibilityLabel={label} style={styles.info}>
      {icon}
      <Text style={[styles.infoText, { color: colors.muted }]}>{children}</Text>
    </View>
  );
}

export function PopoverDivider() {
  const colors = useColors();
  return <View style={[styles.divider, { backgroundColor: colors.line }]} />;
}

// One of the popover's actions. A `dimmed` action can be pressed but says,
// when it is, why it doesn't apply now.
export function PopoverAction({
  icon,
  label,
  hint,
  disabled,
  dimmed,
  onPress,
}: {
  icon: ReactNode;
  label: string;
  hint: string | null;
  disabled: boolean;
  dimmed: boolean;
  onPress: () => void;
}) {
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={hint ?? undefined}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        {
          opacity: disabled || dimmed ? 0.35 : 1,
          backgroundColor: pressed ? colors.bubble : undefined,
        },
      ]}
    >
      {icon}
      <Text style={[styles.actionText, { color: colors.text }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  room: { position: "absolute" },
  card: {
    maxHeight: "100%",
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    elevation: 6,
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  // Sized to its content, within the card's height.
  scroll: { flexGrow: 0 },
  content: { paddingVertical: 6 },
  info: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 30,
    paddingHorizontal: 14,
  },
  infoText: { flex: 1, fontSize: 13, fontVariant: ["tabular-nums"] },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 6,
  },
  action: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 48,
    paddingHorizontal: 14,
  },
  actionText: { fontSize: 15 },
});
