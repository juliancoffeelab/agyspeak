import { StyleSheet, View } from "react-native";

import { Failure } from "../../ui/notice/Failure";

// A chat that couldn't be opened: the chat shown before stays open. Shows
// the error's details, a retry and a way back.
export function OpenFailure({
  error,
  onRetry,
  onClose,
}: {
  error: Error;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <View style={styles.failure}>
      <Failure
        message="Couldn’t open this chat."
        behind={{ kind: "thrown", cause: error }}
      >
        <Failure.Hint>
          It couldn’t be read. Your saved chats are kept.
        </Failure.Hint>
        <Failure.Retry onPress={onRetry} />
        <Failure.Close onPress={onClose} />
      </Failure>
    </View>
  );
}

const styles = StyleSheet.create({ failure: { padding: 20 } });
