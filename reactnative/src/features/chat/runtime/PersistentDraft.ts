import {
  summarizeDraft,
  type DraftSummary,
  type KeptRecording,
  type PhotoAttachment,
  type PhotoInput,
} from "../storage/contracts.ts";
import type { AudioRef } from "./log.ts";
import type { SentPart } from "./machine.ts";
import {
  captureAsync,
  err,
  mapErr,
  ok,
  orThrow,
  type Result,
} from "../../../utils/result.ts";
import { invariant } from "../../../utils/invariant.ts";
import { serial } from "../../../utils/serial.ts";

import type { DraftContents, DraftRecording } from "../storage/repository.ts";
import { editDraft, type Draft } from "./draft.ts";

// A chat's draft, as long as its session: its value and debounce timer.
// Writes are supplied by the chat's storage; edits never publish chat
// state.
type PhotoStorage = {
  initial: PhotoAttachment[];
  // Each resolves with the draft's photos as saved after it.
  add: (photos: PhotoInput[]) => Promise<PhotoAttachment[]>;
  remove: (key: string) => Promise<PhotoAttachment[]>;
};
// The draft's recording: its file written as the draft's as it ends, its
// bytes saved later for a message sending it (see
// `ChatRepository.keepRecording`).
type RecordingStorage = {
  initial: DraftRecording | null;
  keep: (kept: KeptRecording) => Promise<void>;
  // Resolves with the bytes as saved, its file deleted after; null when
  // the file is gone, and the recording dropped with it.
  save: (kept: KeptRecording) => Promise<AudioRef | null>;
  // Removes it, its file too if it is still in one.
  remove: (recording: DraftRecording) => Promise<void>;
};
// What the draft asks of storage.
export type DraftOperation =
  | "save"
  | "add-photos"
  | "remove-photo"
  | "keep-recording"
  | "save-recording"
  | "remove-recording";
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
// What a save of the whole draft left unsaved: one failure for its text,
// its recording or both.
export type Flushed = Result<void, DraftFailure[]>;

// The draft holds its content once, as storage does: its text, its photos
// and its recording change only when a storage call does, and show what it
// returned. While a message is sent from the draft (`held`, the chat's
// machine says) nothing is edited: the saved draft holds the message until
// its write takes it, and a message given back never left. Every storage
// operation resolves with its result and never rejects; a save that fails
// in the background is told with `onError`.
//
// A recording is the draft's from the moment it ends: its file is written
// as the draft's at once, and its bytes are saved as its text is, by
// `flush`. Its work runs one job at a time, each on the recording as the
// one before left it.
export class PersistentDraft {
  readonly key: number;
  readonly value: Draft;
  readonly chatId: string;
  suspended = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private closed = false;
  private pending: Promise<Stored<void>> = Promise.resolve(ok(undefined));
  // The photo and recording edits begun so far, settled or not: a send
  // waits for them, and sends what they left.
  private edits: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private photoSnapshot: PhotoAttachment[];
  private summarized: DraftSummary = null;
  private readonly photoStorage: PhotoStorage;
  private recordingSnapshot: DraftRecording | null;
  private readonly recordingStorage: RecordingStorage;
  private readonly recordings = serial();
  private readonly persist: (text: string) => Promise<void>;
  // What a message being sent from the draft takes from it, if one is.
  private readonly held: () => SentPart | null;
  private readonly onError: (cause: Error) => void;

  constructor(
    key: number,
    chatId: string,
    text: string,
    persist: (text: string) => Promise<void>,
    onError: (cause: Error) => void,
    photoStorage: PhotoStorage,
    recordingStorage: RecordingStorage,
    held: () => SentPart | null,
  ) {
    this.recordingStorage = recordingStorage;
    this.recordingSnapshot = recordingStorage.initial;
    this.photoStorage = photoStorage;
    this.photoSnapshot = photoStorage.initial;
    this.key = key;
    this.chatId = chatId;
    this.value = { text, version: 0 };
    this.persist = persist;
    this.held = held;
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
  // What `held` says changed.
  changed() {
    this.notify();
  }

  // What the draft holds, but for a message being sent from it: the same
  // object until that changes.
  get summary(): DraftSummary {
    const held = this.held();
    const text = held === "text";
    const next = summarizeDraft({
      text: text ? "" : this.value.text,
      photos: text ? 0 : this.photoSnapshot.length,
      recording: this.recordingSnapshot !== null && held !== "recording",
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
  get editable() {
    return !this.closed && !this.suspended && this.held() === null;
  }
  // Why a photo or recording edit isn't taken now, if it isn't. A closed
  // or suspended draft takes none either, silently: its composer is gone,
  // or locked while its chat changes, and callers check before editing.
  private refusal(): Result<void, EditRefused> | null {
    if (this.held() !== null) return err({ kind: "sending" });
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
  private showRecording(recording: DraftRecording | null) {
    if (this.closed) return;
    this.recordingSnapshot = recording;
    this.notify();
  }
  // `job`, run after the recording work before it, stored as an edit a send
  // waits for.
  private recordingJob(operation: DraftOperation, job: () => Promise<void>) {
    return this.storedEdit(operation, async () =>
      orThrow(await this.recordings.run(job)),
    );
  }

  // Takes a recording just ended, the draft's from now, whatever the draft
  // takes otherwise: its file is written as the draft's, and its bytes
  // saved. A closed draft, of a chat the app is closing, only writes its
  // file; the next start saves it.
  async keepRecording(kept: KeptRecording): Promise<Stored<void>> {
    invariant(
      this.closed || this.recordingSnapshot === null,
      "Nothing records while the draft holds a recording.",
    );
    this.showRecording({ kind: "file", kept });
    const written = await this.recordingJob("keep-recording", () =>
      this.recordingStorage.keep(kept),
    );
    if (!written.ok || this.closed) return written;
    return this.saveRecording();
  }
  // Saves the recording's bytes, if they are still only in its file.
  private saveRecording(): Promise<Stored<void>> {
    return this.recordingJob("save-recording", async () => {
      const recording = this.recordingSnapshot;
      if (this.closed || recording?.kind !== "file") return;
      const audio = await this.recordingStorage.save(recording.kept);
      this.showRecording(audio === null ? null : { kind: "saved", audio });
    });
  }
  // Removes the recording, as it is when the work before has ended: being
  // saved, it is removed once saved.
  removeRecording(): Promise<Edited> {
    const refused = this.refusal();
    if (refused !== null) return Promise.resolve(refused);
    return this.recordingJob("remove-recording", async () => {
      const recording = this.recordingSnapshot;
      if (recording === null) return;
      await this.recordingStorage.remove(recording);
      this.showRecording(null);
    });
  }

  edit(text: string) {
    if (!this.editable || this.value.text === text) return;
    editDraft(this.value, text);
    this.notify();
    this.dirty = true;
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushText().then((flushed) => {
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
    return this.held() !== null;
  }
  // Settles once the photo and recording edits begun so far have: what a
  // message sent now takes is what they leave.
  edited(): Promise<unknown> {
    return this.edits;
  }
  // Saves the text, and the recording's bytes if they are only in its file
  // still. What stays unsaved is saved again by the next flush.
  async flush(): Promise<Flushed> {
    const text = this.flushText();
    const recording = this.saveRecording();
    const failures = [await text, await recording].flatMap((saved) =>
      saved.ok ? [] : [saved.error],
    );
    return failures.length === 0 ? ok(undefined) : err(failures);
  }
  // Saves the text. Unsaved, the edits stay unsaved, to be saved by the
  // next save.
  private flushText(): Promise<Stored<void>> {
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

  // What the write of a message sent from the draft left in it. The
  // recording is the draft's own work's, but for one the message took.
  show(saved: DraftContents, tookRecording: boolean) {
    if (this.closed) return;
    editDraft(this.value, saved.text);
    this.photoSnapshot = saved.photos;
    if (tookRecording) this.recordingSnapshot = null;
    this.notify();
  }

  // Settles once the recording work begun so far has.
  settled(): Promise<void> {
    return this.recordings.drained();
  }

  close() {
    this.cancelTimer();
    this.closed = true;
    this.suspended = true;
    this.listeners.clear();
  }
}
