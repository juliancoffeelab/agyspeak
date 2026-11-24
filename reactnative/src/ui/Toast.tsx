import { Pressable, StyleSheet, Text, View } from "react-native";
import X from "lucide-react-native/icons/x";

import { Failure } from "./Failure";
import type { Failed } from "./formatError";
import { useColors } from "./theme";

// A notice that floats over the top of the region it is rendered in, instead
// of taking space from it and moving what is below. One with an error behind
// it is shown as a failure, whose details open the error in full.
export function Toast({
  failed,
  onDismiss,
}: {
  failed: Failed;
  onDismiss: () => void;
}) {
  const colors = useColors();
  if (failed.cause !== null)
    return (
      <View
        style={[
          styles.floating,
          styles.failure,
          { backgroundColor: colors.surface },
        ]}
      >
        <Failure
          message={failed.message}
          hint={null}
          error={failed.cause}
          onRetry={null}
          onDismiss={onDismiss}
        />
      </View>
    );
  return (
    <View
      style={[
        styles.floating,
        styles.toast,
        { borderColor: colors.line, backgroundColor: colors.surface },
      ]}
    >
      <Text
        accessibilityRole="alert"
        style={[styles.text, { color: colors.text }]}
      >
        {failed.message}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss message"
        onPress={onDismiss}
        style={styles.dismiss}
      >
        <X size={20} color={colors.muted} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  floating: {
    position: "absolute",
    top: 8,
    left: 12,
    right: 12,
    zIndex: 1,
    elevation: 3,
  },
  // The failure's card draws its own border; this carries the shadow.
  failure: { borderRadius: 14 },
  toast: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
  },
  text: {
    flex: 1,
    paddingHorizontal: 20,
    paddingVertical: 12,
    fontSize: 14,
    lineHeight: 21,
  },
  dismiss: {
    minHeight: 48,
    minWidth: 48,
    alignItems: "center",
    justifyContent: "center",
  },
});
