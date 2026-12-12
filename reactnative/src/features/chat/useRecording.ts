import { useEffect, useMemo, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import {
  AudioQuality,
  IOSOutputFormat,
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
} from "expo-audio";
import { getDocumentAsync } from "expo-document-picker";
import { File } from "expo-file-system";

import { useChatScope } from "./chatContext";
import { notify } from "../../ui/notice/ConfirmDialog";
import { showToast } from "../../ui/notice/Toast";
import { removeFile } from "../../device/files";
import type { KeptRecording } from "./storage/contracts";
import { summarizeLevels } from "./runtime/log";
import {
  AUDIO_FORMATS,
  MAX_AUDIO_BYTES,
  megabytes,
} from "../../providers/openrouter/transport";
import {
  RecordingSession,
  type RecordingClip,
} from "../../device/recording/RecordingSession";

// A recording stops by itself at this, or sooner at the chat's message
// share. Ten minutes at the bitrate below is about 3.6 MB.
const MAX_RECORDING_SECONDS = 600;

// Speech: mono AAC in M4A at 48 kbit/s.
const RECORDING_OPTIONS = {
  extension: ".m4a",
  sampleRate: 44_100,
  numberOfChannels: 1,
  bitRate: 48_000,
  android: { outputFormat: "mpeg4", audioEncoder: "aac" },
  ios: {
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.MAX,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: { mimeType: "audio/webm", bitsPerSecond: 48_000 },
  isMeteringEnabled: true,
} as const;

// Takes a finished clip for its chat's draft, whose it is from then on,
// file and all.
type KeepClip = (kept: KeptRecording) => void;

// Hands a recorder's or the picker's clip to its chat with its file, unless
// the file holds nothing to keep, which is told. Its format and size are
// checked here, once.
const handOver = (keep: KeepClip) => (clip: RecordingClip) => {
  const file = new File(clip.uri);
  if (!file.exists || !file.size || file.size > MAX_AUDIO_BYTES) {
    removeFile(clip.uri);
    notify({
      title: "Input unavailable",
      reason: `Choose a nonempty audio file under ${megabytes(MAX_AUDIO_BYTES)}.`,
    });
    return;
  }
  keep({
    file: clip.uri,
    format: clip.format,
    durationMillis: clip.durationMillis ?? null,
    levels: clip.levels === undefined ? null : summarizeLevels(clip.levels),
  });
};

export function useRecording(active: boolean) {
  const { speech: replySpeech, audio } = useChatScope();
  const recorder = useAudioRecorder(RECORDING_OPTIONS);
  const session = useMemo(
    () =>
      new RecordingSession({
        permission: async () =>
          (await getRecordingPermissionsAsync()).granted ||
          (await requestRecordingPermissionsAsync()).granted,
        prepare: async () => {
          if (!(await replySpeech.stop()))
            throw new Error("Couldn’t stop read-aloud before recording.");
          await setAudioModeAsync({
            allowsRecording: true,
            playsInSilentMode: true,
          });
          await recorder.prepareToRecordAsync();
        },
        record: (seconds) => recorder.record({ forDuration: seconds }),
        stop: async () => {
          try {
            await recorder.stop();
          } finally {
            await setAudioModeAsync({
              allowsRecording: false,
              playsInSilentMode: true,
            });
          }
        },
        status: () => recorder.getStatus(),
        uri: () => recorder.uri,
        remove: removeFile,
        audio,
        refused: (text) => showToast({ kind: "note", text }),
        failed: (message, cause) =>
          showToast({ kind: "failure", message, cause }),
        stoppedAtLimit: () =>
          notify({
            title: "Recording stopped",
            reason:
              "The recording reached its time limit. You can send it or discard it.",
          }),
      }),
    [recorder, replySpeech, audio],
  );
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);

  useEffect(() => {
    session.setActive(active && AppState.currentState === "active");
    const listener = AppState.addEventListener("change", (next) =>
      session.setActive(active && next === "active"),
    );
    return () => {
      listener.remove();
      session.setActive(false);
    };
  }, [session, active]);
  // The screen going away ends a recording, which its chat keeps.
  useEffect(() => () => session.setActive(false), [session]);
  useEffect(() => {
    if (state.phase !== "recording") return;
    const timer = setInterval(() => session.sample(), 150);
    return () => clearInterval(timer);
  }, [session, state.phase]);

  // Picks an audio file for the chat `keep` is of: whether one was handed
  // over.
  function attach(keep: KeepClip) {
    return session.pick(async (): Promise<RecordingClip | null> => {
      const result = await getDocumentAsync({
        type: "audio/*",
        copyToCacheDirectory: true,
        multiple: false,
      });
      const asset = result.assets?.[0];
      if (result.canceled || asset === undefined) return null;
      const format = asset.name.split(".").at(-1)?.toLowerCase() ?? "";
      if (!AUDIO_FORMATS.includes(format)) {
        removeFile(asset.uri);
        showToast({
          kind: "note",
          text: `Choose a supported audio file under ${megabytes(MAX_AUDIO_BYTES)}.`,
        });
        return null;
      }
      return { uri: asset.uri, format };
    }, handOver(keep));
  }
  return {
    state,
    // The recording stops by itself after the given seconds, or at the
    // longest recording allowed when that is shorter. However it ends but
    // by `discard`, its clip is handed to `keep`.
    start: (seconds: number, keep: KeepClip) =>
      session.start(Math.min(MAX_RECORDING_SECONDS, seconds), handOver(keep)),
    // Ends the recording, handing its clip over.
    finish: () => session.finish(),
    discard: () => session.discard(),
    attach,
  };
}
