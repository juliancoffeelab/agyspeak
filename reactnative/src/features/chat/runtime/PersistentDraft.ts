import {
  summarizeDraft,
  type DraftSummary,
  type PhotoAttachment,
  type PhotoInput,
} from "../storage/contracts.ts";
import type { AudioRef } from "./log.ts";
import {
  captureAsync,
  err,
  mapErr,
  ok,
  type Result,
} from "../../../utils/result.ts";

import type { DraftContents } from "../storage/repository.ts";
import {
  editDraft,
  REFUSED,
  type Draft,
  type SendOutcome,
  type TurnResult,
} from "./draft.ts";

// One composer session owns its native-input value and debounce timer. Writes
// are supplied by the controller's SQLite queue, for the chat this draft
// belongs to; edits never publish chat state.
type PhotoStorage = {
  initial: PhotoAttachment[];
  // Each resolves with the draft's photos as saved after it.
  add: (photos: PhotoInput[]) => Promise<PhotoAttachment[]>;
  remove: (key: string) => Promise<PhotoAttachment[]>;
};
// The draft's recording, saved for a message sending it (see
// `ChatRepository.stageRecording`).
type RecordingStorage = {
  initial: AudioRef | null;
  remove: () => Promise<void>;
};
// The draft's message as it is sent: its text and photos as saved.
export type DraftMessage = {
  text: string;
  photos: readonly PhotoAttachment[];
};
// How the draft's messages are sent. Each resolves saved once the write of
// the message commits, which takes what it sent from the saved draft, with
// what it left there; or refused when it is refused or given back unsent.
type Messages = {
  send: (message: DraftMessage) => Promise<SendOutcome>;
  sendRecording: (recording: AudioRef) => Promise<SendOutcome>;
};
// What the draft asks of storage.
export type DraftOperation =
  "save" | "add-photos" | "remove-photo" | "remove-recording";
// A storage operation of the draft that failed, and why.
export type DraftFailure = {
  kind: "storage";
  operation: DraftOperation;
  cause: Error;
};
// An edit the draft doesn't take while a message is sent from it.
export type EditRefused = { kind: "sending" };
export type EditFailure = EditRefused | DraftFailure;
type Stored<T> = Result<T, DraftFailure>;
type Edited = Result<void, EditFailure>;

// The draft holds its content once, as storage does: its text, its photos
// and its recording change only when a storage call does, and show what it
// returned. While a message is sent from the draft nothing is edited: the
// saved draft holds the message until its write takes it, and a message
// given back never left. Every storage operation resolves with its result
// and never rejects; a save that fails in the background is told with
// `onError`.
export class PersistentDraft {
  readonly key: number;
  readonly value: Draft;
  readonly chatId: string;
  suspended = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private closed = false;
  // What a message being sent from the draft takes from it, if one is.
  private sent: "message" | "recording" | null = null;
  private pending: Promise<Stored<void>> = Promise.resolve(ok(undefined));
  // The photo and recording edits begun so far, settled or not: a send
  // waits for them, and sends what they left.
  private edits: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private photoSnapshot: PhotoAttachment[];
  private summarized: DraftSummary = null;
  private readonly photoStorage: PhotoStorage;
  private recordingSnapshot: AudioRef | null;
  private readonly recordingStorage: RecordingStorage;
  private readonly persist: (text: string) => Promise<void>;
  private readonly messages: Messages;
  private readonly onError: (cause: Error) => void;

  constructor(
    key: number,
    chatId: string,
    text: string,
    persist: (text: string) => Promise<void>,
    onError: (cause: Error) => void,
    photoStorage: PhotoStorage,
    recordingStorage: RecordingStorage,
    messages: Messages,
  ) {
    this.recordingStorage = recordingStorage;
    this.recordingSnapshot = recordingStorage.initial;
    this.photoStorage = photoStorage;
    this.photoSnapshot = photoStorage.initial;
    this.key = key;
    this.chatId = chatId;
    this.value = { text, version: 0 };
    this.persist = persist;
    this.messages = messages;
    this.onError = onError;
  }
  // Subscribers select small input booleans; native edits don't publish history.
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private notify() {
    this.listeners.forEach((listener) => listener());
  }

  // What the draft holds, but for a message being sent from it: the same
  // object until that changes.
  get summary(): DraftSummary {
    const message = this.sent === "message";
    const next = summarizeDraft({
      text: message ? "" : this.value.text,
      photos: message ? 0 : this.photoSnapshot.length,
      recording: this.recordingSnapshot !== null && this.sent !== "recording",
    });
    const last = this.summarized;
    if (
      next === null ||
      last === null ||
      next.text !== last.text ||
      next.photos !== last.photos ||
      next.recording !== last.recording
    )
      this.summarized = next;
    return this.summarized;
  }

  // `run`, a storage operation, with what it throws as its failure.
  private async stored<T>(
    operation: DraftOperation,
    run: () => Promise<T>,
  ): Promise<Stored<T>> {
    return mapErr(await captureAsync([Error], run), (cause): DraftFailure => ({
      kind: "storage",
      operation,
      cause,
    }));
  }
  // `operation`, stored as an edit a send waits for.
  private storedEdit<T>(
    operation: DraftOperation,
    run: () => Promise<T>,
  ): Promise<Stored<T>> {
    const edit = this.stored(operation, run);
    this.edits = Promise.allSettled([this.edits, edit]);
    return edit;
  }
  // Whether the draft takes edits now.
  private get editable() {
    return !this.closed && !this.suspended && this.sent === null;
  }
  // Why a photo or recording edit isn't taken now, if it isn't. A closed
  // or suspended draft takes none either, silently: its composer is gone,
  // or locked while its chat changes, and callers check before editing.
  private refusal(): Result<void, EditRefused> | null {
    if (this.sent !== null) return err({ kind: "sending" });
    return this.closed || this.suspended ? ok(undefined) : null;
  }

  getPhotos = () => this.photoSnapshot;
  // An edit the draft doesn't take now changes nothing.
  async addPhotos(photos: PhotoInput[]): Promise<Edited> {
    const refused = this.refusal();
    if (refused !== null) return refused;
    const added = await this.storedEdit("add-photos", () =>
      this.photoStorage.add(photos),
    );
    if (!added.ok) return added;
    this.showPhotos(added.value);
    return ok(undefined);
  }
  async removePhoto(key: string): Promise<Edited> {
    const refused = this.refusal();
    if (refused !== null) return refused;
    const removed = await this.storedEdit("remove-photo", () =>
      this.photoStorage.remove(key),
    );
    if (!removed.ok) return removed;
    this.showPhotos(removed.value);
    return ok(undefined);
  }
  private showPhotos(saved: PhotoAttachment[]) {
    if (this.closed) return;
    this.photoSnapshot = saved;
    this.notify();
  }

  getRecording = () => this.recordingSnapshot;
  // The recording just saved as the draft's.
  showRecording(recording: AudioRef) {
    if (this.closed) return;
    this.recordingSnapshot = recording;
    this.notify();
  }
  async removeRecording(): Promise<Edited> {
    const refused = this.refusal();
    if (refused !== null) return refused;
    const removed = await this.storedEdit("remove-recording", () =>
      this.recordingStorage.remove(),
    );
    if (removed.ok && !this.closed) {
      this.recordingSnapshot = null;
      this.notify();
    }
    return removed;
  }

  edit(text: string) {
    if (!this.editable || this.value.text === text) return;
    editDraft(this.value, text);
    this.notify();
    this.dirty = true;
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().then((flushed) => {
        if (!flushed.ok) this.onError(flushed.error.cause);
      });
    }, 400);
  }
  private cancelTimer() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
  // Whether edits exist that no save has made durable yet.
  get unsaved() {
    return this.dirty;
  }
  // Whether a message is being sent from the draft.
  get sending() {
    return this.sent !== null;
  }
  // Saves the text. Unsaved, the edits stay unsaved, to be saved by the
  // next save.
  flush(): Promise<Stored<void>> {
    this.cancelTimer();
    if (this.closed || !this.dirty) return this.pending;
    this.dirty = false;
    this.pending = this.write(this.value.text);
    return this.pending;
  }
  private async write(text: string): Promise<Stored<void>> {
    // Unsaved however it ends, a throw that escapes the capture included.
    let saved = false;
    try {
      const result = await this.stored("save", () => this.persist(text));
      saved = result.ok;
      return result;
    } finally {
      if (!saved) this.dirty = true;
    }
  }

  // Sends the draft's text and photos as a message.
  send(): Promise<TurnResult> {
    return this.sendWith("message", () =>
      this.messages.send({
        text: this.value.text,
        photos: this.photoSnapshot,
      }),
    );
  }
  // Sends the draft's recording, saved already, as a message.
  sendRecording(): Promise<TurnResult> {
    return this.sendWith("recording", async () => {
      const recording = this.recordingSnapshot;
      if (recording === null) return REFUSED;
      return this.messages.sendRecording(recording);
    });
  }
  // Unless the text is saved first, nothing is sent: the turn is refused,
  // and the failure is told. Saved, the draft shows what the write of the
  // message left in it.
  private async sendWith(
    sent: "message" | "recording",
    run: () => Promise<SendOutcome>,
  ): Promise<TurnResult> {
    if (!this.editable) return "refused";
    this.sent = sent;
    this.notify();
    try {
      // What an edit begun before it leaves is what is sent.
      await this.edits;
      const saved = await this.flush();
      if (!saved.ok) {
        this.onError(saved.error.cause);
        return "refused";
      }
      const outcome = await run();
      if (outcome.kind === "refused") return "refused";
      this.show(outcome.draft);
      return "saved";
    } finally {
      this.sent = null;
      this.notify();
    }
  }
  private show(saved: DraftContents) {
    if (this.closed) return;
    editDraft(this.value, saved.text);
    this.photoSnapshot = saved.photos;
    this.recordingSnapshot = saved.recording;
  }

  close() {
    this.cancelTimer();
    this.closed = true;
    this.suspended = true;
    this.listeners.clear();
  }
}
