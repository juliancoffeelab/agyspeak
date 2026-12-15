import type { StoreApi } from "zustand/vanilla";

import {
  ChatRuntime,
  NOT_CONNECTED,
  type ChatView,
  type Input,
} from "./chatRuntime.ts";
import { photosIssue, validatePhotos } from "./inputLimits.ts";
import type { AudioRef, ModelFacts, PhotoRef } from "./log.ts";
import {
  draftHeld,
  openChat,
  refusal,
  step,
  type Chat,
  type Command,
  type SentPart,
} from "./machine.ts";
import { PersistentDraft, type DraftFailure } from "./PersistentDraft.ts";
import {
  RECORDING_LOST,
  RECORDING_UNSAVED,
  saveKeptRecording,
  type RecordingFiles,
} from "./recordings.ts";
import type { TurnResult } from "./draft.ts";
import type {
  ChatList,
  ChatRepository,
  Conversation,
  DraftContents,
} from "../storage/repository.ts";
import type { KeptRecording, PhotoAttachment } from "../storage/contracts.ts";
import type { StreamReply } from "../../../providers/openrouter/transport.ts";
import { discard, err, ok, type Result } from "../../../utils/result.ts";
import { invariant } from "../../../utils/invariant.ts";

// One chat as this app session works with it: its machine's runtime, its
// draft, the model chosen for it, and the message being sent from it. All
// it does is to its own chat; which chat is open is the workspace's. A
// recording is the chat's draft's from the moment it ends, whatever the
// screen shows (see `PersistentDraft`).

export const DRAFT_UNSAVED =
  "Couldn’t save the message you were typing. Leaving the app will lose it.";
export const BUSY = "Another change is still being saved.";
const NOT_SENT = "Couldn’t send";
const SENDING = "A message is being sent.";
const NO_RECORDING = "The draft holds no recording.";

// What the app tells the person, which has no place of its own on screen: a
// refusal in passing (a note), a refusal they must not miss (a notice), or
// a failure with the error behind it.
export type Told =
  | { kind: "note"; text: string }
  | { kind: "notice"; title: string; reason: string }
  | { kind: "failure"; message: string; cause: Error };

// What a save of a draft that failed tells: `text` for its text.
export function unsavedTold(failure: DraftFailure, text: string): Told {
  return {
    kind: "failure",
    message: failure.operation === "save" ? text : RECORDING_UNSAVED,
    cause: failure.cause,
  };
}

// Why a message wasn't sent: a reason to tell, told already, or the chat
// closing, with no composer left to tell it in.
type NotSent =
  { kind: "refused"; reason: string } | { kind: "told" } | { kind: "closing" };

// A message to check: text and photos, or a recording. A recording not
// saved yet is known by its duration alone, which a picked file may lack.
export type SendCheck =
  | { kind: "text"; text: string; photos: readonly PhotoAttachment[] }
  | { kind: "recording"; saved: AudioRef }
  | { kind: "recording"; saved: null; durationMillis: number | null };

export type SessionPorts = {
  store: ChatRepository;
  reply: StreamReply;
  apiKey: () => string | null;
  defaultModel: () => string;
  facts: (model: string) => ModelFacts;
  now: () => number;
  tell: (told: Told) => void;
  files: RecordingFiles;
  onList: (list: ChatList) => void;
  // The chat's phase changed.
  onPhase: () => void;
  // Takes the workspace's lock for a change to be saved: its release, or
  // null when another change holds it.
  hold: () => (() => void) | null;
};

// A draft's photo as a message sending it names it.
const messagePhoto = (photo: PhotoAttachment): PhotoRef => ({
  key: photo.key,
  width: photo.width,
  height: photo.height,
  encodedLength: photo.encodedLength,
});

export class ChatSession {
  readonly id: string;
  readonly runtime: ChatRuntime;
  readonly draft: PersistentDraft;
  private readonly ports: SessionPorts;
  // The chat's model as chosen before its first message; null for the
  // default.
  private chosen: string | null;
  // What the message the chat took is answered with: saved once its write
  // commits, refused when the chat gives it back.
  private answering: ((result: TurnResult) => void) | null = null;
  private disposed = false;
  // The chat is deleted.
  private closed = false;

  constructor(
    conversation: Conversation,
    draft: DraftContents,
    draftKey: number,
    ports: SessionPorts,
  ) {
    const { id, log, selectedModel } = conversation;
    this.id = id;
    this.ports = ports;
    this.chosen = log.length === 0 ? selectedModel : null;
    const model =
      log.length > 0 && selectedModel !== null
        ? selectedModel
        : (selectedModel ?? ports.defaultModel());
    const { store } = ports;
    this.runtime = new ChatRuntime(
      id,
      openChat(
        log,
        ports.facts(model),
        conversation.reasoningLevel,
        ports.now(),
      ),
      conversation.thumbnails,
      {
        apiKey: ports.apiKey,
        reply: ports.reply,
        readMedia: (keys) => store.readMedia(keys),
        writeLog: (keep, entries, sent, writtenModel, now) =>
          store.writeLog(id, keep, entries, sent, writtenModel, now),
        onList: ports.onList,
        onSaved: (message, contents) => {
          this.draft.show(contents, message.audio !== null);
          this.answer("saved");
        },
        // The message never left the saved draft (see `PersistentDraft`).
        onReturned: () => this.answer("refused"),
        now: ports.now,
      },
    );
    this.draft = new PersistentDraft(
      draftKey,
      id,
      draft.text,
      (value) => store.saveDraft(id, value),
      (cause) => this.failed(DRAFT_UNSAVED, cause),
      {
        initial: draft.photos,
        // A photo is checked once, as it is attached.
        add: (inputs) => {
          validatePhotos(inputs);
          return store.addPhotoDraft(id, inputs);
        },
        remove: (key) => store.removePhotoDraft(id, key),
      },
      {
        initial: draft.recording,
        keep: (kept) => store.keepRecording(id, kept),
        save: async (kept) => {
          const audio = await saveKeptRecording(store, ports.files, id, kept);
          if (audio === null)
            ports.tell({ kind: "note", text: RECORDING_LOST });
          return audio;
        },
        remove: async (recording) => {
          await store.removeRecordingDraft(id);
          if (recording.kind === "file")
            ports.files.remove(recording.kept.file);
        },
      },
      () => draftHeld(this.chat),
    );
    this.runtime.view.subscribe((view, previous) => {
      if (view.chat.phase.kind !== previous.chat.phase.kind)
        this.ports.onPhase();
      if (draftHeld(view.chat) !== draftHeld(previous.chat))
        this.draft.changed();
    });
  }

  get view(): StoreApi<ChatView> {
    return this.runtime.view;
  }
  get chat(): Chat {
    return this.runtime.chat;
  }
  // Whether a message is being made ready to send: Send is pressed and the
  // chat hasn't taken it yet.
  get sending() {
    const { phase } = this.chat;
    return (phase.kind === "unsaved" ? phase.resume : phase).kind === "sending";
  }

  private answer(result: TurnResult) {
    const resolve = this.answering;
    this.answering = null;
    resolve?.(result);
  }
  private answered(): Promise<TurnResult> {
    return new Promise((resolve) => {
      this.answering = resolve;
    });
  }

  // Tells why a message wasn't sent: it stays in the draft.
  private reject(issue: string): TurnResult {
    this.ports.tell({ kind: "notice", title: NOT_SENT, reason: issue });
    return "refused";
  }
  private failed(message: string, cause: Error) {
    this.ports.tell({ kind: "failure", message, cause });
  }
  private refuse(text: string) {
    this.ports.tell({ kind: "note", text });
    return false;
  }

  // Why the chat wouldn't take `message` now, null when unknown: the send
  // stepped and set aside. `chat` is the caller's, so a view checks against
  // the one it shows.
  sendIssue(chat: Chat, message: SendCheck): string | null {
    const command: Command =
      message.kind === "text"
        ? {
            kind: "send",
            text: message.text.trim(),
            photos: message.photos.map(messagePhoto),
          }
        : {
            kind: "send-recording",
            // Not saved yet, it is stepped as a stand-in of its duration.
            // What isn't known of it counts as none: its length is checked
            // again once it is saved.
            audio:
              message.saved !== null
                ? message.saved
                : {
                    key: "",
                    format: "",
                    encodedLength: 0,
                    durationMillis: message.durationMillis,
                    levels: null,
                  },
          };
    const now = this.ports.now();
    // Send pressed, unless it was.
    let pressed = chat;
    if (chat.phase.kind !== "sending") {
      const press = step(
        chat,
        { kind: "begin-send", message: message.kind },
        now,
      );
      if (press.refused !== null) return press.refused;
      pressed = press.chat;
    }
    return step(pressed, command, now).refused;
  }

  // Ends a send that stopped short: a reason is told, and the chat closing
  // is dropped.
  private unsent(result: { ok: false; error: NotSent }): TurnResult {
    const { error } = result;
    if (error.kind === "refused") this.reject(error.reason);
    else if (error.kind === "closing")
      discard(result, "The chat is closing: no composer is left to tell.");
    return "refused";
  }

  // Send pressed for `message`: the chat waits for it now, unless refused.
  private press(message: SentPart): Result<void, NotSent> {
    if (this.disposed) return err({ kind: "closing" });
    if (this.draft.sending) return err({ kind: "refused", reason: SENDING });
    if (!this.draft.editable) return err({ kind: "refused", reason: BUSY });
    if (this.ports.apiKey() === null)
      return err({ kind: "refused", reason: NOT_CONNECTED });
    const refused = this.runtime.dispatch({ kind: "begin-send", message });
    return refused === null
      ? ok(undefined)
      : err({ kind: "refused", reason: refused });
  }
  // The message being sent, now ready: saved once its write commits,
  // refused when the chat refuses it or gives it back.
  private dispatch(event: Input): Promise<TurnResult> | null {
    const answer = this.answered();
    const refused = this.runtime.dispatch(event);
    if (refused === null) return answer;
    this.answering = null;
    this.reject(refused);
    return null;
  }
  // The draft as edits left it, saved, its recording's bytes too: unless it
  // is, nothing is sent, and the failure is told.
  private async saved(): Promise<Result<void, NotSent>> {
    await this.draft.edited();
    const flushed = await this.draft.flush();
    if (!flushed.ok)
      for (const failure of flushed.error)
        this.ports.tell(unsavedTold(failure, DRAFT_UNSAVED));
    if (this.disposed) return err({ kind: "closing" });
    return flushed.ok ? ok(undefined) : err({ kind: "told" });
  }

  // Sends the draft's text and photos, as saved.
  async send(): Promise<TurnResult> {
    const pressed = this.press("text");
    if (!pressed.ok) return this.unsent(pressed);
    let sent: Promise<TurnResult> | null = null;
    try {
      const saved = await this.saved();
      if (!saved.ok) return this.unsent(saved);
      const text = this.draft.value.text;
      const photos = this.draft.getPhotos();
      const issue =
        photosIssue(photos) ??
        this.sendIssue(this.chat, { kind: "text", text, photos });
      if (issue !== null) return this.reject(issue);
      this.runtime.addThumbnails(
        Object.fromEntries(photos.map((photo) => [photo.key, photo.thumbnail])),
      );
      sent = this.dispatch({
        kind: "send",
        text: text.trim(),
        photos: photos.map(messagePhoto),
      });
    } finally {
      if (sent === null) this.runtime.dispatch({ kind: "unsent" });
    }
    return sent === null ? "refused" : sent;
  }

  // Takes a recording just ended or picked: the draft's from here,
  // whatever is open (see `PersistentDraft.keepRecording`). A failure is
  // told; the recording stays the draft's, to be saved again.
  async keepRecording(kept: KeptRecording) {
    if (this.closed) {
      this.ports.files.remove(kept.file);
      return;
    }
    const written = await this.draft.keepRecording(kept);
    if (!written.ok && !this.closed)
      this.failed(RECORDING_UNSAVED, written.error.cause);
  }

  // Sends the draft's recording, its bytes saved first, as the draft's
  // text is, so they are stored once however often it is sent.
  async sendRecording(): Promise<TurnResult> {
    const pressed = this.press("recording");
    if (!pressed.ok) return this.unsent(pressed);
    let sent: Promise<TurnResult> | null = null;
    try {
      const saved = await this.saved();
      if (!saved.ok) return this.unsent(saved);
      // Discarded before Send was pressed, or its file gone, which is told.
      const recording = this.draft.getRecording();
      if (recording === null) return this.reject(NO_RECORDING);
      invariant(
        recording.kind === "saved",
        "A saved draft holds its recording's bytes, and a draft holding a recording takes no other.",
      );
      sent = this.dispatch({ kind: "send-recording", audio: recording.audio });
    } finally {
      if (sent === null) this.runtime.dispatch({ kind: "unsent" });
    }
    return sent === null ? "refused" : sent;
  }

  // Runs a command that makes requests; its refusal, or null when it was
  // taken.
  command(
    command: Exclude<
      Input,
      { kind: "send" | "send-recording" | "begin-send" | "unsent" }
    >,
  ) {
    if (
      command.kind !== "stop" &&
      command.kind !== "discard" &&
      command.kind !== "save-again" &&
      command.kind !== "change-model" &&
      this.ports.apiKey() === null
    )
      return NOT_CONNECTED;
    return this.runtime.dispatch(command);
  }

  // Saves the chat's model and gives it to its machine: false when it
  // can't be changed now, which is told. A failed save rejects; the caller
  // shows that.
  async chooseModel(model: string): Promise<boolean> {
    if (this.disposed) return this.refuse(BUSY);
    const reason = refusal(this.chat, "change-model");
    if (reason !== null) return this.refuse(reason);
    const release = this.ports.hold();
    if (release === null) return this.refuse(BUSY);
    try {
      await this.ports.store.setSelectedModel(this.id, model);
    } finally {
      release();
    }
    if (this.chat.log.length === 0) this.chosen = model;
    const refused = this.runtime.dispatch({
      kind: "change-model",
      model: this.ports.facts(model),
    });
    return refused !== null ? this.refuse(refused) : true;
  }

  // Gives the chat's reasoning level to its machine and saves it: false
  // when it can't be changed now, which is told. The machine takes it
  // first, so a reply started while it is saved asks for the level the
  // person chose, and one refused is never saved. A failed save rejects;
  // the caller shows that, and the chat keeps the level until it is opened
  // again. The chats aren't held for it: it is one value of this chat.
  async chooseReasoning(level: string): Promise<boolean> {
    if (this.disposed) return this.refuse(BUSY);
    const refused = this.runtime.dispatch({ kind: "change-reasoning", level });
    if (refused !== null) return this.refuse(refused);
    await this.ports.store.setReasoningLevel(this.id, level);
    return true;
  }

  // What a model takes may have changed: the chat is told what is known of
  // its model now. A chat with nothing in it yet answers with the chosen
  // model, else the default.
  inputsChanged() {
    const { chat } = this;
    const model =
      chat.log.length > 0
        ? chat.model.id
        : (this.chosen ?? this.ports.defaultModel());
    const facts = this.ports.facts(model);
    if (model !== chat.model.id)
      this.runtime.dispatch({ kind: "change-model", model: facts });
    else this.runtime.dispatch({ kind: "capabilities", model: facts });
  }

  // Left for another chat, or locked while it changes: the draft takes no
  // edits until resumed. What runs and is sent goes on.
  suspend() {
    this.draft.suspended = true;
  }
  resume() {
    this.draft.suspended = false;
  }

  // Stops what runs, and resolves once what that wrote is saved or failed.
  settle() {
    return this.runtime.settle();
  }

  // Closes the chat for good, as it is deleted: nothing it does is saved
  // after. A message no write took is given back; it never left the draft.
  async close() {
    this.disposed = true;
    this.closed = true;
    await this.runtime.dispose();
    this.answer("refused");
    this.draft.close();
    // A recording still in its file had its row deleted with the chat.
    await this.draft.settled();
    const recording = this.draft.getRecording();
    if (recording?.kind === "file")
      this.ports.files.remove(recording.kept.file);
  }

  // Closes the chat as the app does, saving its draft first, its
  // recording's bytes too: what stayed unsaved.
  async dispose() {
    this.disposed = true;
    await this.runtime.dispose();
    this.answer("refused");
    const flushed = await this.draft.flush();
    this.draft.close();
    return flushed;
  }
}
