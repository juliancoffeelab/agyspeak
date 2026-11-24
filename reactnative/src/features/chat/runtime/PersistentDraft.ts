import {
  summarizeDraft,
  type DraftSummary,
  type PhotoAttachment,
  type PhotoInput,
} from "../storage/contracts.ts";
import type { AudioRef } from "./log.ts";
import {
  captureAsync,
  mapErr,
  ok,
  type Result,
} from "../../../utils/result.ts";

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
  remove: (key: string) => Promise<PhotoAttachment[]>;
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
// What the draft asks of storage: its text saved, its photos listed as
// saved or read whole, or its recording read.
export type DraftOperation =
  "save" | "list-photos" | "read-photos" | "read-recording";
// A storage operation of the draft that failed, and why.
export type DraftFailure = { operation: DraftOperation; cause: Error };
type Stored<T> = Result<T, DraftFailure>;

// Every storage operation resolves with its result and never rejects. What
// fails is told with `onError`, but for `flush`, whose caller is given the
// failure to tell in its own words.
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
  private pending: Promise<Stored<void>> = Promise.resolve(ok(undefined));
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
  private readonly onError: (failure: DraftFailure) => void;

  constructor(
    key: number,
    chatId: string,
    text: string,
    persist: (text: string) => Promise<void>,
    onError: (failure: DraftFailure) => void,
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

  // `run`, a storage operation, with what it throws as its failure.
  private async stored<T>(
    operation: DraftOperation,
    run: () => Promise<T>,
  ): Promise<Stored<T>> {
    return mapErr(await captureAsync([Error], run), (cause) => ({
      operation,
      cause,
    }));
  }
  private told<T>(result: Stored<T>): Stored<T> {
    if (!result.ok) this.onError(result.error);
    return result;
  }

  getPhotos = () => this.photoSnapshot;
  // A closed draft no longer owns its storage.
  readPhotos(): Promise<Stored<PhotoInput[]>> {
    if (this.closed) return Promise.resolve(ok([]));
    return this.stored("read-photos", () => this.photoStorage.read()).then(
      (read) => this.told(read),
    );
  }
  // The photos of a message being sent stay the draft's until it is
  // saved, so none are added or removed meanwhile.
  async addPhotos(photos: PhotoInput[]) {
    if (this.closed || this.suspended || this.submitting) return;
    this.showPhotos(await this.photoStorage.add(photos));
  }
  async removePhoto(key: string) {
    if (this.closed || this.suspended || this.submitting) return;
    this.showPhotos(await this.photoStorage.remove(key));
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
        let shown: AudioRef | null = recording;
        try {
          // Unread, the recording shown stays, and the failure is told.
          const read =
            result === "saved"
              ? ok(null)
              : this.told(
                  await this.stored("read-recording", () =>
                    this.recordingStorage.read(),
                  ),
                );
          if (read.ok) shown = read.value;
        } finally {
          this.submittingRecording = false;
          if (!this.closed) this.recordingSnapshot = shown;
          this.notify();
        }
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
      void this.flush().then((flushed) => this.told(flushed));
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
  flush(): Promise<Stored<void>> {
    if (this.submitting) {
      this.cancelTimer();
      return this.pending;
    }
    return this.save();
  }
  // Unsaved, the edits stay unsaved, to be saved by the next save.
  private save(): Promise<Stored<void>> {
    this.cancelTimer();
    if (this.closed || !this.dirty) return this.pending;
    this.dirty = false;
    this.pending = this.write(this.value.text);
    return this.pending;
  }
  private async write(text: string): Promise<Stored<void>> {
    // Unsaved however it fails, a throw that isn't an Error included.
    let saved = false;
    try {
      const result = await this.stored("save", () => this.persist(text));
      saved = result.ok;
      return result;
    } finally {
      if (!saved) this.dirty = true;
    }
  }
  // Sends the draft as a message with `save`. A message refused, or given
  // back unsent, is the draft's again (see `submitDraft`); its photos never
  // left the saved draft, which shows them again. Unless the draft is
  // saved first, nothing is sent: the turn is refused, the text stays, and
  // the failure is told. It resolves with the turn's result; what fails to
  // be saved or read after it is told with `onError`, so a message sent
  // whose draft couldn't be saved after is still "saved".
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
  ): Promise<TurnResult> {
    let sent = false;
    try {
      // The saved draft holds exactly the message sent.
      const saved = this.told(await this.save());
      if (!saved.ok) return "refused";
      sent = true;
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
      if (result === "refused" && !this.closed) {
        const listed = this.told(
          await this.stored("list-photos", () => this.photoStorage.list()),
        );
        if (listed.ok) this.showPhotos(listed.value);
      }
      return result;
    } finally {
      this.submitting = false;
      // The message's write took the saved draft, or it was given back:
      // save what the draft holds now, typed meanwhile or given back.
      if (sent) {
        this.dirty = true;
        if (!this.closed) this.told(await this.flush());
      }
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
