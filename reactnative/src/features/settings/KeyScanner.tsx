import { useRef, useState } from "react";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ChatHeader } from "../../ui/ChatHeader";
import { Overlay } from "../../ui/Overlay";
import { Screen } from "../../ui/Screen";
import { parseKeyInput } from "../../providers/openrouter/key";
import { useColors } from "../../ui/theme";

export function KeyScanner({
  onRead,
  onClose,
}: {
  onRead: (key: string) => void;
  onClose: () => void;
}) {
  const colors = useColors();
  const [permission, requestPermission] = useCameraPermissions();
  const [error, setError] = useState<string | null>(null);
  const scannedRef = useRef(false);
  return (
    <Overlay
      keyboard="dismiss"
      placement="fill"
      closeLabel="Close key scanner"
      onClose={onClose}
    >
      <Screen keyboard="pad" background={colors.background}>
        <ChatHeader
          mode="settings"
          title="Scan key"
          closeLabel="Close key scanner"
          onClose={onClose}
        />
        {permission?.granted === true ? (
          <CameraView
            style={styles.screen}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={({ data }) => {
              if (scannedRef.current) return;
              const key = parseKeyInput(data);
              if (!key.ok) {
                // Either refusal: the scanner keeps reading.
                setError("This QR does not contain an OpenRouter key.");
                return;
              }
              scannedRef.current = true;
              onRead(key.value);
            }}
          />
        ) : (
          <View style={styles.explanation}>
            <Text style={[styles.hint, { color: colors.text }]}>
              Allow the camera to scan the QR displayed on your computer.
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                void requestPermission();
              }}
              style={styles.button}
            >
              <Text style={{ color: colors.text }}>Allow camera</Text>
            </Pressable>
          </View>
        )}
        <Text
          accessibilityRole={error !== null ? "alert" : "text"}
          style={[styles.hint, { color: colors.muted }]}
        >
          {error ?? "Point the camera at the key QR. It stays on this device."}
        </Text>
      </Screen>
    </Overlay>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  button: { padding: 16, minHeight: 48, justifyContent: "center" },
  explanation: { flex: 1, justifyContent: "center", padding: 20 },
  hint: { fontSize: 15, lineHeight: 23, padding: 20 },
});
