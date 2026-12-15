import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  AppState,
} from "react-native";
import { CameraView, type CameraCapturedPicture } from "expo-camera";
import { StatusBar } from "expo-status-bar";
import { Overlay } from "../../ui/Overlay";
import { Screen } from "../../ui/Screen";
import X from "lucide-react-native/icons/x";
import SwitchCamera from "lucide-react-native/icons/switch-camera";
import { cameraPictureSize } from "./photoInteraction";
import { removeFile } from "../../device/files";
import { Failure } from "../../ui/notice/Failure";
import { showToast } from "../../ui/notice/Toast";
import { captureAsync } from "../../utils/result";

function remove(uri: string | null) {
  if (uri !== null) removeFile(uri);
}

export function PhotoCamera({
  onClose,
  onAttach,
}: {
  onClose: () => void;
  // Whether it was attached; why not is told by it.
  onAttach: (photo: CameraCapturedPicture) => Promise<boolean>;
}) {
  const cameraRef = useRef<CameraView>(null);
  const aliveRef = useRef(false);
  const lockedRef = useRef(false);
  const uriRef = useRef<string | null>(null);
  const [photo, setPhoto] = useState<CameraCapturedPicture | null>(null);
  const [facing, setFacing] = useState<"back" | "front">("back");
  const [size, setSize] = useState<string>();
  const [ready, setReady] = useState(false);
  const [working, setWorking] = useState(false);
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const [error, setError] = useState<string | null>(null);
  const [shotFailure, setShotFailure] = useState<Error | null>(null);
  useEffect(() => {
    aliveRef.current = true;
    const subscription = AppState.addEventListener("change", (state) => {
      setForeground(state === "active");
      if (state !== "active") setReady(false);
    });
    return () => {
      aliveRef.current = false;
      subscription.remove();
      remove(uriRef.current);
    };
  }, []);
  async function readyCamera() {
    const camera = cameraRef.current;
    if (camera === null) return;
    const discovered = await captureAsync([Error], async () =>
      cameraPictureSize(await camera.getAvailablePictureSizesAsync()),
    );
    // Keep the platform default if size discovery is unavailable.
    if (discovered.ok && aliveRef.current && cameraRef.current === camera)
      setSize(discovered.value);
    if (aliveRef.current && cameraRef.current === camera) setReady(true);
  }
  async function shoot() {
    if (lockedRef.current || !ready || cameraRef.current === null) return;
    lockedRef.current = true;
    setWorking(true);
    setError(null);
    setShotFailure(null);
    const camera = cameraRef.current;
    try {
      const shot = await captureAsync([Error], () =>
        camera.takePictureAsync({ quality: 0.85, shutterSound: false }),
      );
      if (!aliveRef.current) {
        if (shot.ok) remove(shot.value.uri);
        return;
      }
      if (!shot.ok) {
        setShotFailure(shot.error);
        return;
      }
      uriRef.current = shot.value.uri;
      setPhoto(shot.value);
    } finally {
      lockedRef.current = false;
      if (aliveRef.current) setWorking(false);
    }
  }
  async function attach() {
    if (photo === null || lockedRef.current) return;
    lockedRef.current = true;
    setWorking(true);
    setError(null);
    try {
      const attached = await captureAsync([Error], async () => {
        if ((await onAttach(photo)) && aliveRef.current) onClose();
      });
      if (!attached.ok)
        showToast({
          kind: "failure",
          message: "Couldn’t attach the photo.",
          cause: attached.error,
        });
    } finally {
      lockedRef.current = false;
      if (aliveRef.current) setWorking(false);
    }
  }
  function retake() {
    remove(uriRef.current);
    uriRef.current = null;
    setPhoto(null);
    setReady(false);
    setError(null);
  }
  return (
    <Overlay
      keyboard="dismiss"
      placement="fill"
      closeLabel="Close camera"
      onClose={onClose}
    >
      <Screen keyboard="pad" background="black">
        <StatusBar style="light" />
        <View style={styles.header}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close camera"
            onPress={onClose}
            style={styles.icon}
          >
            <X size={24} color="white" />
          </Pressable>
        </View>
        <View style={styles.preview}>
          {photo !== null ? (
            <Image
              source={{ uri: photo.uri }}
              style={StyleSheet.absoluteFill}
              resizeMode="contain"
              accessibilityLabel="Photo review"
            />
          ) : (
            foreground && (
              <CameraView
                key={facing}
                ref={cameraRef}
                style={StyleSheet.absoluteFill}
                facing={facing}
                pictureSize={size}
                onCameraReady={() => {
                  void readyCamera();
                }}
                onMountError={() =>
                  setError("Couldn’t open the camera. Close it and try again.")
                }
              />
            )
          )}
        </View>
        {error !== null && (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        )}
        {shotFailure !== null && (
          <View style={styles.failure}>
            <Failure
              message="Couldn’t take the photo."
              behind={{ kind: "thrown", cause: shotFailure }}
            >
              <Failure.Retry onPress={() => void shoot()} />
            </Failure>
          </View>
        )}
        <View style={styles.actions}>
          {photo !== null ? (
            <>
              <Pressable
                accessibilityRole="button"
                disabled={working}
                onPress={retake}
                style={styles.action}
              >
                <Text style={styles.label}>Retake photo</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={working}
                onPress={() => {
                  void attach();
                }}
                style={[styles.action, styles.attach]}
              >
                {working ? (
                  <ActivityIndicator color="black" />
                ) : (
                  <Text style={styles.attachLabel}>Attach photo</Text>
                )}
              </Pressable>
            </>
          ) : (
            <>
              <View style={styles.icon} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Take photo"
                disabled={!ready || working || !foreground}
                onPress={() => {
                  void shoot();
                }}
                style={[styles.shutter, { opacity: ready ? 1 : 0.4 }]}
              >
                {working ? (
                  <ActivityIndicator color="black" />
                ) : (
                  <View style={styles.shutterInner} />
                )}
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Switch camera"
                disabled={working}
                onPress={() => {
                  setReady(false);
                  setSize(undefined);
                  setFacing((current) =>
                    current === "back" ? "front" : "back",
                  );
                }}
                style={styles.icon}
              >
                <SwitchCamera size={25} color="white" />
              </Pressable>
            </>
          )}
        </View>
      </Screen>
    </Overlay>
  );
}
const styles = StyleSheet.create({
  header: { alignItems: "flex-end" },
  icon: {
    width: 52,
    height: 52,
    alignItems: "center",
    justifyContent: "center",
  },
  preview: { flex: 1, overflow: "hidden" },
  actions: {
    minHeight: 108,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-around",
    gap: 16,
    paddingHorizontal: 20,
  },
  action: {
    flex: 1,
    minHeight: 52,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 26,
  },
  attach: { backgroundColor: "white" },
  label: { color: "white", fontSize: 16 },
  attachLabel: { color: "black", fontSize: 16, fontWeight: "600" },
  error: { color: "white", padding: 16 },
  failure: { padding: 16 },
  shutter: {
    width: 76,
    height: 76,
    borderRadius: 38,
    borderWidth: 3,
    borderColor: "white",
    alignItems: "center",
    justifyContent: "center",
  },
  shutterInner: {
    width: 62,
    height: 62,
    backgroundColor: "white",
    borderRadius: 31,
  },
});
