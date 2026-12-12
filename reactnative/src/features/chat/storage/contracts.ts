// Chat records shared by storage, the runtime and the UI. Storage maps SQL
// rows into these; nothing here knows about SQL or providers.
// The named chat is not saved: it was deleted, or never existed.
export class MissingChatError extends Error {
  name = "MissingChatError";
  constructor() {
    super("Chat no longer exists.");
  }
}
export type AudioMetadata = {
  format: string;
  durationMillis?: number;
  levels?: number[];
};
export type AudioInput = AudioMetadata & { data: string };
// A recording a draft holds by its file, a URI, until its bytes are saved:
// what its message's audio will name but the bytes. `levels` are the bars
// a message shows, or null when none were measured.
export type KeptRecording = {
  file: string;
  format: string;
  durationMillis: number | null;
  levels: number[] | null;
};
// A photo to show whole, of a draft or a message, by its media key.
export type PhotoReference = { key: string; width: number; height: number };
export type PhotoInput = {
  data: string;
  thumbnail: string;
  width: number;
  height: number;
};
// A photo a draft holds, saved in `media` when attached: what a message
// sending it names, and the thumbnail it is shown by.
export type PhotoAttachment = Omit<PhotoInput, "data"> & {
  key: string;
  encodedLength: number;
};
// What a chat's unsent draft holds; null when it holds nothing.
export type DraftSummary = {
  text: string;
  photos: number;
  recording: boolean;
} | null;
export function summarizeDraft(draft: NonNullable<DraftSummary>): DraftSummary {
  const { text, photos, recording } = draft;
  return text.trim() !== "" || photos > 0 || recording
    ? { text, photos, recording }
    : null;
}
// A chat as History lists it. `title` is null until its first message saves
// it: that chat is the new chat.
export type ChatSummary = {
  id: string;
  title: string | null;
  updatedAt: number;
  preview: string;
  draft: DraftSummary;
};
