import {
  summarizeDraft,
  type DraftSummary,
  type PhotoAttachment,
  type PhotoInput,
} from "../storage/contracts.ts";
import type { AudioRef } from "./log.ts";

import {
  editDraft,
  submitDraft,
  type Draft,
  type TurnResult,
} from "./draft.ts";

// One composer session owns its native-input value and debounce timer. Writes
// are supplied by the controller's SQLite queue, for the chat this draft
// belongs to; edits never publish chat state.
type PhotoStorage = {
  initial: PhotoAttachment[];
  read: () => Promise<PhotoInput[]>;
  add: (photos: PhotoInput[]) => Promise<PhotoAttachment[]>;
  remove: (id: number) => Promise<PhotoAttachment[]>;
  // The draft's photos as saved.
  list: () => Promise<PhotoAttachment[]>;
};
// The draft's recording, saved for a message sending it (see
// `ChatRepository.stageRecording`).
type RecordingStorage = {
  initial: AudioRef | null;
  read: () => Promise<AudioRef | null>;
  remove: () => Promise<void>;
};
export class PersistentDraft {
  readonly key: number;
  readonly value: Draft;
  readonly chatId: string;
  suspended = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private closed = false;
  private submitting = false;
  // A message of the draft's recording is being sent.
  private submittingRecording = false;
  private pending: Promise<void> = Promise.resolve();
  private submission: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  // What shows the draft's text, told when a message is given back to it.
  private readonly restoredListeners = new Set<(text: string) => void>();
  private photoSnapshot: PhotoAttachment[];
  private summarized: DraftSummary = null;
  private readonly photoStorage: PhotoStorage;
  private recordingSnapshot: AudioRef | null;
  private readonly recordingStorage: RecordingStorage;
  private readonly persist: (text: string) => Promise<void>;
  private readonly onError: () => void;

  constructor(
    key: number,
    chatId: string,
    text: string,
    persist: (text: string) => Promise<void>,
    onError: () => void,
    photoStorage: PhotoStorage,
    recordingStorage: RecordingStorage,
  ) {
    this.recordingStorage = recordingStorage;
    this.recordingSnapshot = recordingStorage.initial;
    this.photoStorage = photoStorage;
    this.photoSnapshot = photoStorage.initial;
    this.key = key;
    this.chatId = chatId;
    this.value = { text, version: 0 };
    this.persist = persist;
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

  // Calls `listener` with the text a message given back puts in the draft.
  onRestored(listener: (text: string) => void) {
    this.restoredListeners.add(listener);
    return () => {
      this.restoredListeners.delete(listener);
    };
  }

  // What the draft holds as shown, but for a message being sent from it:
  // the same object until that changes.
  get summary(): DraftSummary {
    const next = summarizeDraft({
      text: this.value.text,
      photos: this.photoSnapshot.length,
      recording: this.recordingSnapshot !== null && !this.submittingRecording,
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

  getPhotos = () => this.photoSnapshot;
  // A closed draft no longer owns its storage.
  readPhotos() {
    return this.closed ? Promise.resolve([]) : this.photoStorage.read();
  }
  // The photos of a message being sent stay the draft's until it is
  // saved, so none are added or removed meanwhile.
  async addPhotos(photos: PhotoInput[]) {
    if (this.closed || this.suspended || this.submitting) return;
    this.showPhotos(await this.photoStorage.add(photos));
  }
  async removePhoto(id: number) {
    if (this.closed || this.suspended || this.submitting) return;
    this.showPhotos(await this.photoStorage.remove(id));
  }
  private showPhotos(saved: PhotoAttachment[]) {
    if (this.closed) return;
    this.photoSnapshot = saved;
    this.notify();
  }
  consumePhotos() {
    this.photoSnapshot = [];
    this.notify();
  }

  // The draft's recording: one being sent shows until its message is
  // written.
  getRecording = () => this.recordingSnapshot;
  get sendingRecording() {
    return this.submittingRecording;
  }
  // The recording just saved as the draft's.
  showRecording(recording: AudioRef) {
    if (this.closed) return;
    this.recordingSnapshot = recording;
    this.notify();
  }
  async removeRecording() {
    if (this.closed || this.suspended || this.submittingRecording) return;
    await this.recordingStorage.remove();
    if (this.closed) return;
    this.recordingSnapshot = null;
    this.notify();
  }
  // Sends the draft's recording as a message with `save`. It stays saved as
  // the draft's until the message's write takes it; one refused, or given
  // back unsent, is the draft's still.
  async submitRecording(
    save: (recording: AudioRef) => Promise<TurnResult>,
  ): Promise<TurnResult> {
    const recording = this.recordingSnapshot;
    if (this.submittingRecording || recording === null) return "refused";
    this.submittingRecording = true;
    this.notify();
    const submission = (async () => {
      let result: TurnResult = "refused";
      try {
        result = await save(recording);
        return result;
      } finally {
        // Unread, the recording shown stays, and the failure is told.
        const shown =
          result === "saved"
            ? null
            : await this.recordingStorage.read().catch(() => {
                this.onError();
                return recording;
              });
        this.submittingRecording = false;
        if (!this.closed) this.recordingSnapshot = shown;
        this.notify();
      }
    })();
    this.submission = Promise.all([
      this.submission,
      submission.catch(() => {}),
    ]).then(() => {});
    return submission;
  }

  edit(text: string) {
    if (this.closed || this.suspended || this.value.text === text) return;
    editDraft(this.value, text);
    this.notify();
    this.dirty = true;
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(this.onError);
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
  // Whether a message submitted from the draft is still being sent.
  get sending() {
    return this.submitting || this.submittingRecording;
  }
  // Saves the text, except while a message is being sent: the saved draft
  // holds that message until its write takes it, and what is typed
  // meanwhile is saved after.
  flush() {
    if (this.submitting) {
      this.cancelTimer();
      return this.pending;
    }
    return this.save();
  }
  private save() {
    this.cancelTimer();
    if (this.closed || !this.dirty) return this.pending;
    this.dirty = false;
    this.pending = this.persist(this.value.text).catch((cause) => {
      this.dirty = true;
      throw cause;
    });
    return this.pending;
  }
  // Sends the draft as a message with `save`. A message refused, or given
  // back unsent, is the draft's again (see `submitDraft`); its photos never
  // left the saved draft, which shows them again. It resolves with the
  // turn's result: what fails to be saved or read after it is told with
  // `onError`.
  submit(
    save: (text: string) => Promise<TurnResult>,
    clear: () => void,
    allowEmpty: boolean,
  ): Promise<TurnResult> {
    if (this.submitting) return Promise.resolve("refused");
    this.submitting = true;
    const submission = this.send(save, clear, allowEmpty);
    this.submission = Promise.all([
      this.submission,
      submission.catch(() => {}),
    ]).then(() => {});
    return submission;
  }
  // Resolves once a message being sent from the draft is answered and what
  // the draft holds after it is saved or failed to.
  settled() {
    return this.submission;
  }
  private async send(
    save: (text: string) => Promise<TurnResult>,
    clear: () => void,
    allowEmpty: boolean,
  ) {
    try {
      // The saved draft holds exactly the message sent.
      await this.save().catch(this.onError);
      const result = await submitDraft(
        this.value,
        save,
        () => {
          this.notify();
          clear();
        },
        (text) => {
          this.notify();
          this.restoredListeners.forEach((listener) => listener(text));
        },
        allowEmpty,
      );
      // Unread, the photos shown stay, and the failure is told.
      if (result === "refused" && !this.closed)
        await this.photoStorage
          .list()
          .then((photos) => this.showPhotos(photos), this.onError);
      return result;
    } finally {
      this.submitting = false;
      // The message's write took the saved draft, or it was given back:
      // save what the draft holds now, typed meanwhile or given back.
      this.dirty = true;
      if (!this.closed) await this.flush().catch(this.onError);
    }
  }
  close() {
    this.cancelTimer();
    this.closed = true;
    this.suspended = true;
    this.listeners.clear();
    this.restoredListeners.clear();
  }
}
