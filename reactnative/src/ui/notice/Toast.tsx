import { useEffect } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

import { Failure } from "./Failure";
import { close, raise, type Shown } from "./toastStack";
import { useColors } from "../theme";

// What floats over the app for a moment: a note that something was refused,
// which goes by itself, or a failure with no place of its own on screen,
// which stays until it is closed.
export type Toast =
  | { kind: "note"; text: string }
  | { kind: "failure"; message: string; cause: Error };

// How long a note stays.
const NOTE_MS = 4000;

const stack = createStore<readonly Shown[]>(() => []);
let lastId = 0;

// Anything may raise a toast, including code outside the component tree.
export function showToast(toast: Toast) {
  stack.setState((shown) => raise(shown, toast, ++lastId), true);
}

export function closeToast(id: number) {
  stack.setState((shown) => close(shown, id), true);
}

// Shows the toasts over everything, newest at the top. Mounted once, above
// the routes and their overlays.
export function ToastHost() {
  const insets = useSafeAreaInsets();
  const shown = useStore(stack);
  if (!shown.length) return null;
  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.host,
        {
          top: insets.top + 8,
          left: insets.left + 12,
          right: insets.right + 12,
        },
      ]}
    >
      {shown.map((entry) =>
        entry.toast.kind === "note" ? (
          <Note
            key={entry.id}
            id={entry.id}
            raised={entry.raised}
            text={entry.toast.text}
          />
        ) : (
          // The failure's card draws its own border; this carries the shadow.
          <View key={entry.id} style={styles.failure}>
            <Failure
              message={entry.toast.message}
              behind={{ kind: "thrown", cause: entry.toast.cause }}
            >
              <Failure.Close onPress={() => closeToast(entry.id)} />
            </Failure>
          </View>
        ),
      )}
    </View>
  );
}

function Note({
  id,
  raised,
  text,
}: {
  id: number;
  raised: number;
  text: string;
}) {
  const colors = useColors();
  // Raised again, it stays its full time from then.
  useEffect(() => {
    const timer = setTimeout(() => closeToast(id), NOTE_MS);
    return () => clearTimeout(timer);
  }, [id, raised]);
  return (
    <Pressable
      accessibilityRole="alert"
      onPress={() => closeToast(id)}
      style={[
        styles.note,
        { borderColor: colors.line, backgroundColor: colors.surface },
      ]}
    >
      <Text style={[styles.text, { color: colors.text }]}>{text}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  host: { position: "absolute", gap: 8 },
  failure: { borderRadius: 14, elevation: 3 },
  note: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    elevation: 3,
  },
  text: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    fontSize: 14,
    lineHeight: 21,
  },
});
