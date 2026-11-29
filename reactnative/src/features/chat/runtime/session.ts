import type { StoreApi } from "zustand/vanilla";

import {
  ChatRuntime,
  NOT_CONNECTED,
  type ChatView,
  type Input,
} from "./chatRuntime.ts";
import { photosIssue, validatePhotos } from "./inputLimits.ts";
import { summarizeLevels, type ModelFacts, type PhotoRef } from "./log.ts";
import {
  draftHeld,
  openChat,
  refusal,
  step,
  type Chat,
  type Command,
  type SentPart,
} from "./machine.ts";
import { PersistentDraft } from "./PersistentDraft.ts";
import type { TurnResult } from "./draft.ts";
import type {
  ChatList,
  ChatRepository,
  Conversation,
  DraftContents,
} from "../storage/repository.ts";
import type { AudioMetadata, PhotoAttachment } from "../storage/contracts.ts";
import {
  validateAudioPayload,
  type StreamReply,
} from "../../../providers/openrouter/transport.ts";
import { capture, captureAsync } from "../../../utils/result.ts";

// One chat as this app session works with it: its machine's runtime, its
// draft, the model chosen for it, and the message being sent from it. All
// it does is to its own chat; which chat is open is the workspace's.

export const DRAFT_UNSAVED =
  "Couldn’t save the message you were typing. Leaving the app will lose it.";
const RECORDING_UNSAVED = "Couldn’t save the recording.";
export const BUSY = "Another change is still being saved.";
const NOT_SENT = "Couldn’t send";

// What the app tells the person, which has no place of its own on screen: a
// refusal in passing (a note), a refusal they must not miss (a notice), or
// a failure with the error behind it.
export type Told =
  | { kind: "note"; text: string }
  | { kind: "notice"; title: string; reason: string }
  | { kind: "failure"; message: string; cause: Error };

// A clip the composer hands over as Send is pressed, the session's from
// then on: `read` gives its bytes, and `settled` is told once whether it was
// saved as the draft's recording, after which the clip's file isn't needed.
export type Clip = AudioMetadata & {
  read: () => Promise<string>;
  settled: (saved: boolean) => void;
};

// A message to check: text and photos, or a recording.
export type SendCheck =
  | { kind: "text"; text: string; photos: readonly PhotoAttachment[] }
  | {
      kind: "recording";
      format: string;
      encodedLength: number;
      durationMillis: number | null;
    };

export type SessionPorts = {
  store: ChatRepository;
  reply: StreamReply;
  apiKey: () => string | null;
  defaultModel: () => string;
  facts: (model: string) => ModelFacts;
  now: () => number;
  tell: (told: Told) => void;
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
      openChat(log, ports.facts(model), ports.now()),
      conversation.thumbnails,
      {
        apiKey: ports.apiKey,
        reply: ports.reply,
        readMedia: (keys) => store.readMedia(keys),
        writeLog: (keep, entries, sent, writtenModel, now) =>
          store.writeLog(id, keep, entries, sent, writtenModel, now),
        onList: ports.onList,
        onSaved: (_, contents) => {
          this.draft.show(contents);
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
        remove: () => store.removeRecordingDraft(id),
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
            audio: {
              key: "",
              format: message.format,
              encodedLength: message.encodedLength,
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

  // Send pressed for `message`: whether the chat waits for it now. A draft
  // holding one already, or not taking edits, refuses silently.
  private press(message: SentPart): boolean {
    if (!this.draft.editable || this.disposed) return false;
    if (this.ports.apiKey() === null) {
      this.reject(NOT_CONNECTED);
      return false;
    }
    const refused = this.runtime.dispatch({ kind: "begin-send", message });
    if (refused !== null) this.reject(refused);
    return refused === null;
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
  // The draft's text as edits left it, saved: unless it is, nothing is
  // sent, and the failure is told.
  private async saved(): Promise<boolean> {
    await this.draft.edited();
    const flushed = await this.draft.flush();
    if (!flushed.ok) this.failed(DRAFT_UNSAVED, flushed.error.cause);
    return flushed.ok && !this.disposed;
  }

  // Sends the draft's text and photos, as saved.
  async send(): Promise<TurnResult> {
    if (!this.press("text")) return "refused";
    let sent: Promise<TurnResult> | null = null;
    try {
      if (!(await this.saved())) return "refused";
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

  // Sends a recording: `clip`, saved as the draft's first, or else the
  // draft's own, saved already, so its bytes are stored once however often
  // it is sent. A clip is the session's from here, sent in this chat
  // whatever is open, and told settled once whatever happens.
  async sendRecording(clip: Clip | null): Promise<TurnResult> {
    let saved = clip === null;
    let sent: Promise<TurnResult> | null = null;
    let pressed = false;
    try {
      if (clip === null && this.draft.getRecording() === null) return "refused";
      pressed = this.press("recording");
      if (!pressed) return "refused";
      if (clip !== null) {
        await this.draft.edited();
        saved = await this.stage(clip);
        if (!saved) return "refused";
      }
      if (!(await this.saved())) return "refused";
      const recording = this.draft.getRecording();
      if (recording === null) return "refused";
      sent = this.dispatch({ kind: "send-recording", audio: recording });
    } finally {
      if (clip !== null && !saved) clip.settled(false);
      if (pressed && sent === null) this.runtime.dispatch({ kind: "unsent" });
    }
    return sent === null ? "refused" : sent;
  }
  // Reads `clip` and saves it as the draft's recording: whether it was,
  // which, saved or not, is told to the clip.
  private async stage(clip: Clip): Promise<boolean> {
    const data = await clip.read();
    const audio = { ...clip, data };
    const valid = capture([Error], () => validateAudioPayload(audio));
    if (!valid.ok) {
      this.reject(valid.error.message);
      return false;
    }
    const durationMillis = clip.durationMillis ?? null;
    const issue = this.sendIssue(this.chat, {
      kind: "recording",
      format: clip.format,
      encodedLength: data.length,
      durationMillis,
    });
    if (issue !== null) {
      this.reject(issue);
      return false;
    }
    if (this.disposed) return false;
    const staged = await captureAsync([Error], () =>
      this.ports.store.stageRecording(this.id, data, {
        format: clip.format,
        durationMillis,
        levels: clip.levels !== undefined ? summarizeLevels(clip.levels) : null,
      }),
    );
    if (!staged.ok) {
      this.failed(RECORDING_UNSAVED, staged.error);
      return false;
    }
    this.draft.showRecording(staged.value);
    clip.settled(true);
    return true;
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
    await this.runtime.dispose();
    this.answer("refused");
    this.draft.close();
  }

  // Closes the chat as the app does, saving the draft first: whether it
  // was saved.
  async dispose() {
    this.disposed = true;
    await this.runtime.dispose();
    this.answer("refused");
    const flushed = await this.draft.flush();
    this.draft.close();
    return flushed;
  }
}
