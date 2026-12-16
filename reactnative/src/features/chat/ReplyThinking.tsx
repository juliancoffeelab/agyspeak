import { useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, {
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import Lightbulb from "lucide-react-native/icons/lightbulb";

import type { Thinking } from "../../providers/openrouter/transport";
import { useColors } from "../../ui/theme";
import { MarkdownMessage } from "./MarkdownMessage";

// A reply part's thinking: one line saying it, its height fixed, which
// opens the thinking below it when pressed and folds it again. It starts
// folded; open, the thinking grows as it comes.
//
// Folding and opening animate the height, clipping the thinking: it stays
// shown while it folds, and is shown as it opens. Open, the height is the
// content's own.

const FOLD_MILLIS = 180;
const LINE_HEIGHT = 22;
// The content's own height, rather than one set.
const NATURAL = -1;
// Taller than any thinking.
const UNLIMITED = 1_000_000;

// How long the model thought, as people read it, such as "12 s".
function duration(millis: number) {
  const seconds = Math.max(1, Math.round(millis / 1000));
  return seconds < 60
    ? `${seconds} s`
    : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

// Opens the thinking from the line to its body's height, then leaves it at
// the content's own.
function open(height: SharedValue<number>, body: number) {
  height.set(
    withSequence(
      withTiming(LINE_HEIGHT + body, { duration: FOLD_MILLIS }),
      withTiming(NATURAL, { duration: 0 }),
    ),
  );
}

export function ReplyThinking({
  thinking,
  writing,
  ended,
}: {
  thinking: Thinking;
  // Whether the part is being written now.
  writing: boolean;
  // Whether its thinking has ended: its text has begun, or the part has.
  ended: boolean;
}) {
  const colors = useColors();
  // Whether the person opened it, null until they first do: the thinking is
  // laid out from then on, and kept while folded.
  const [opened, setOpened] = useState<boolean | null>(null);
  const height = useSharedValue(LINE_HEIGHT);
  // A limit, not a height: at its natural height the limit is out of
  // reach, said outright, since a style left out keeps the last one
  // applied.
  const clip = useAnimatedStyle(() => ({
    maxHeight: height.get() === NATURAL ? UNLIMITED : height.get(),
  }));
  // The body's height as it was last laid out, and whether it opens once it
  // is.
  const measuredRef = useRef<number | null>(null);
  const openingRef = useRef(false);
  const press = () => {
    const measured = measuredRef.current;
    openingRef.current = false;
    if (opened === true) {
      const current = height.get();
      height.set(
        measured === null
          ? LINE_HEIGHT
          : withSequence(
              withTiming(
                current === NATURAL ? LINE_HEIGHT + measured : current,
                { duration: 0 },
              ),
              withTiming(LINE_HEIGHT, { duration: FOLD_MILLIS }),
            ),
      );
    } else if (measured === null) openingRef.current = true;
    else open(height, measured);
    setOpened(opened !== true);
  };

  const words = ended
    ? `Thought for ${duration(thinking.durationMillis)}`
    : "Thinking";
  return (
    <Animated.View style={[styles.clip, clip]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={words}
        accessibilityState={{ expanded: opened === true }}
        hitSlop={12}
        onPress={press}
        style={({ pressed }) => [styles.line, { opacity: pressed ? 0.6 : 1 }]}
      >
        <Lightbulb size={16} strokeWidth={2} color={colors.muted} />
        <Text style={[styles.words, { color: colors.muted }]}>{words}</Text>
      </Pressable>
      {opened !== null && (
        <View
          style={styles.body}
          onLayout={(event) => {
            const measured = event.nativeEvent.layout.height;
            measuredRef.current = measured;
            if (!openingRef.current) return;
            openingRef.current = false;
            open(height, measured);
          }}
        >
          <MarkdownMessage
            text={thinking.text}
            tone="thinking"
            writing={writing && !ended}
          />
        </View>
      )}
    </Animated.View>
  );
}

// Where a reply's text will be, before anything of it has come: one line
// of it, marked as being written.
export function WritingMark() {
  const colors = useColors();
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Writing a reply"
      style={styles.mark}
    >
      <Animated.View
        style={[
          styles.dot,
          {
            backgroundColor: colors.muted,
            animationName: { from: { opacity: 0.25 }, to: { opacity: 0.9 } },
            animationDuration: "900ms",
            animationIterationCount: "infinite",
            animationDirection: "alternate",
            animationTimingFunction: "ease-in-out",
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  // `scroll` clips like `hidden` but leaves the body its own height, so a
  // folded body is measured whole.
  clip: { overflow: "scroll" },
  line: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 6,
    height: LINE_HEIGHT,
  },
  words: { fontSize: 15, lineHeight: LINE_HEIGHT },
  body: { paddingTop: 6 },
  // A reply's first line: its height, its text's start.
  mark: { height: 26, justifyContent: "center" },
  dot: { width: 8, height: 8, borderRadius: 4 },
});
