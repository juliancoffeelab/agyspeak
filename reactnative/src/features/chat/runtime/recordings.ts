import type { AudioRef } from "./log.ts";
import type { KeptRecording } from "../storage/contracts.ts";
import type { ChatRepository } from "../storage/repository.ts";
import type { Told } from "./session.ts";
import { validateAudioPayload } from "../../../providers/openrouter/transport.ts";
import { capture, captureAsync, orPanic } from "../../../utils/result.ts";

// A draft's recording in its file: the file is the draft's until its bytes
// are saved in storage, and deleted only after.

export const RECORDING_UNSAVED =
  "Couldn’t save the recording. It is saved again as you send it or leave the app.";
export const RECORDING_LOST =
  "A recording couldn’t be recovered: its file is gone.";

// The files recordings are in, by URI. `remove` is best effort: a file left
// is the system's to reclaim with the cache.
export type RecordingFiles = {
  exists: (file: string) => boolean;
  // The file's bytes, in base64.
  read: (file: string) => Promise<string>;
  remove: (file: string) => void;
};

// Saves the bytes of chat `chatId`'s draft recording in `kept.file`, then
// deletes the file: the recording as saved, or null when its file is gone,
// and the recording dropped with it.
export async function saveKeptRecording(
  store: ChatRepository,
  files: RecordingFiles,
  chatId: string,
  kept: KeptRecording,
): Promise<AudioRef | null> {
  if (!files.exists(kept.file)) {
    await store.dropKeptRecording(chatId, kept.file);
    return null;
  }
  const data = await files.read(kept.file);
  orPanic(
    capture([Error], () => validateAudioPayload({ format: kept.format, data })),
    "A recording is checked as it ends: its format is one a model takes, and its file nonempty and within the limit.",
  );
  const audio = await store.saveRecording(chatId, kept, data);
  files.remove(kept.file);
  return audio;
}

// Saves the drafts' recordings still in their files, as the app starts: one
// whose file is gone is dropped and told, and a failure is told; that
// recording is saved again by its draft.
export async function recoverRecordings(
  store: ChatRepository,
  files: RecordingFiles,
  tell: (told: Told) => void,
) {
  for (const { chatId, kept } of await store.readKeptRecordings()) {
    const saved = await captureAsync([Error], () =>
      saveKeptRecording(store, files, chatId, kept),
    );
    if (!saved.ok)
      tell({ kind: "failure", message: RECORDING_UNSAVED, cause: saved.error });
    else if (saved.value === null) tell({ kind: "note", text: RECORDING_LOST });
  }
}
