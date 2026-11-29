import { createStore, type StoreApi } from "zustand/vanilla";

import {
  ChatRuntime,
  NOT_CONNECTED,
  providerMessages,
  type ChatView,
  type Input,
} from "./chatRuntime.ts";
import { photosIssue, validatePhotos } from "./inputLimits.ts";
import {
  replyRequest,
  summarizeLevels,
  type AudioRef,
  type Log,
  type ModelFacts,
  type PhotoRef,
} from "./log.ts";
import { openChat, refusal, step, type Chat, type Command } from "./machine.ts";
import { PersistentDraft, type DraftMessage } from "./PersistentDraft.ts";
import { REFUSED, type SendOutcome, type TurnResult } from "./draft.ts";
import type {
  ChatList,
  ChatRepository,
  Conversation,
  DraftContents,
  NewChat,
  Workspace,
} from "../storage/repository.ts";
import type {
  AudioInput,
  ChatSummary,
  PhotoAttachment,
  PhotoReference,
} from "../storage/contracts.ts";
import {
  validateAudioPayload,
  type StreamReply,
} from "../../../providers/openrouter/transport.ts";
import { capture, captureAsync } from "../../../utils/result.ts";

// The chats this session works with: the list, the open chat and its draft,
// and one runtime for each chat opened, which goes on while another is
// open. Commands go to the open chat's machine, which says whether they are
// taken; nothing here decides that.

const DRAFT_UNSAVED =
  "Couldn’t save the message you were typing. Leaving the app will lose it.";
const RECORDING_UNSAVED = "Couldn’t save the recording.";
const KEPT_DRAFT_UNSAVED =
  "Couldn’t save the message you were typing in that chat. Leaving the app will lose it.";
const NOT_REMOVED = "Couldn’t delete that chat. Please try again.";
const BUSY = "Another change is still being saved.";
const NOT_SENT = "Couldn’t send";

export type WorkspaceState = {
  // Null until the chats are first read.
  chats: ChatSummary[] | null;
  // The open chat, as its runtime shows it.
  open: StoreApi<ChatView>;
  draft: PersistentDraft;
  // A chat is being opened or deleted, or its model saved.
  busy: boolean;
  // The chats whose machine is running a request.
  running: readonly string[];
  // Why the saved chats couldn't be listed, until they are.
  chatsFailure: Error | null;
  // The chat that couldn’t be opened (null: the new chat) and why, until
  // another is asked for or it is closed.
  openFailure: { id: string | null; error: Error } | null;
};

// What the workspace tells the person, which has no place of its own on
// screen: a refusal in passing (a note), a refusal they must not miss (a
// notice), or a failure with the error behind it.
export type Told =
  | { kind: "note"; text: string }
  | { kind: "notice"; title: string; reason: string }
  | { kind: "failure"; message: string; cause: Error };

export type ModelInfo = {
  // The model that answers requests to it now (see `answeringModel`).
  answering: (model: string) => string;
  contextLength: (model: string) => number | null;
  maxOutput: (model: string) => number;
  audioIssue: (model: string) => string | null;
  imageIssue: (model: string) => string | null;
};

export type WorkspaceOptions = {
  store: ChatRepository;
  newChat: NewChat;
  reply: StreamReply;
  apiKey: () => string | null;
  defaultModel: () => string;
  models: ModelInfo;
  now: () => number;
  tell: (told: Told) => void;
};

// A draft's photo as a message sending it names it.
const messagePhoto = (photo: PhotoAttachment): PhotoRef => ({
  key: photo.key,
  width: photo.width,
  height: photo.height,
  encodedLength: photo.encodedLength,
});

const RUNNING = ["making-room", "writing", "compacting", "continuing"];

export class ChatWorkspace {
  readonly state: StoreApi<WorkspaceState>;
  private readonly options: WorkspaceOptions;
  private readonly runtimes = new Map<string, ChatRuntime>();
  // A chat's model as it was chosen before its first message, by chat.
  private readonly chosen = new Map<string, string | null>();
  // Drafts left with edits that failed to save, or with a message being
  // sent, kept until their chat is opened again or deleted, and saved again
  // on dispose.
  private readonly retained = new Map<string, PersistentDraft>();
  // What each chat's message being sent is answered with, by chat: at most
  // one is sent and unsaved at a time.
  private readonly sending = new Map<string, (outcome: SendOutcome) => void>();
  private draftKey = 0;
  private chatsSeq = 0;
  private disposed = false;

  constructor(options: WorkspaceOptions) {
    this.options = options;
    const { newChat } = options;
    const runtime = this.runtimeFor({
      id: newChat.id,
      log: [],
      selectedModel: newChat.selectedModel,
      thumbnails: {},
    });
    this.state = createStore<WorkspaceState>()(() => ({
      chats: null,
      open: runtime.view,
      draft: this.createDraft(newChat.id, newChat.draft),
      busy: false,
      running: [],
      chatsFailure: null,
      openFailure: null,
    }));
  }

  private get current() {
    return this.state.getState();
  }
  private publish(update: Partial<WorkspaceState>) {
    this.state.setState(update);
  }
  private get openRuntime() {
    const runtime = this.runtimes.get(this.current.open.getState().id);
    if (runtime === undefined) throw new Error("The open chat has no runtime.");
    return runtime;
  }

  // What is known of `model` as far as requests are concerned.
  facts(model: string): ModelFacts {
    const { models } = this.options;
    return {
      id: model,
      answering: models.answering(model),
      contextLength: models.contextLength(model),
      maxOutput: models.maxOutput(model),
      issues: {
        audio: models.audioIssue(model),
        image: models.imageIssue(model),
      },
    };
  }

  // A chat's model: the one it was sent with, else the one chosen for it,
  // else the default.
  private modelOf(log: Log, chatId: string, selected: string | null) {
    if (log.length > 0 && selected !== null) return selected;
    return this.chosen.get(chatId) ?? selected ?? this.options.defaultModel();
  }

  private runtimeFor(conversation: Conversation): ChatRuntime {
    const existing = this.runtimes.get(conversation.id);
    if (existing !== undefined) return existing;
    const { id, log, selectedModel } = conversation;
    if (log.length === 0) this.chosen.set(id, selectedModel);
    const chat = openChat(
      log,
      this.facts(this.modelOf(log, id, selectedModel)),
      this.options.now(),
    );
    const { store } = this.options;
    const runtime = new ChatRuntime(id, chat, conversation.thumbnails, {
      apiKey: this.options.apiKey,
      reply: this.options.reply,
      readMedia: (keys) => store.readMedia(keys),
      writeLog: (keep, entries, sent, model, now) =>
        store.writeLog(id, keep, entries, sent, model, now),
      onList: (list) => this.applyList(list),
      onSaved: (_, draft) => this.answer(id, { kind: "saved", draft }),
      // The message never left the saved draft (see `PersistentDraft`).
      onReturned: () => this.answer(id, REFUSED),
      now: this.options.now,
    });
    runtime.view.subscribe((view, previous) => {
      if (view.chat.phase.kind !== previous.chat.phase.kind)
        this.refreshRunning();
    });
    this.runtimes.set(id, runtime);
    return runtime;
  }

  private answer(chatId: string, outcome: SendOutcome) {
    const resolve = this.sending.get(chatId);
    this.sending.delete(chatId);
    resolve?.(outcome);
  }

  private refreshRunning() {
    const running = [...this.runtimes.entries()]
      .filter(([, runtime]) => RUNNING.includes(runtime.chat.phase.kind))
      .map(([id]) => id);
    if (running.join() !== this.current.running.join())
      this.publish({ running });
  }

  private applyList(list: ChatList) {
    if (list.seq <= this.chatsSeq) return;
    this.chatsSeq = list.seq;
    this.publish({ chats: list.chats, chatsFailure: null });
  }

  private createDraft(chatId: string, draft: DraftContents) {
    const { store } = this.options;
    return new PersistentDraft(
      ++this.draftKey,
      chatId,
      draft.text,
      (value) => store.saveDraft(chatId, value),
      (cause) => this.failed(DRAFT_UNSAVED, cause),
      {
        initial: draft.photos,
        // A photo is checked once, as it is attached.
        add: (inputs) => {
          validatePhotos(inputs);
          return store.addPhotoDraft(chatId, inputs);
        },
        remove: (key) => store.removePhotoDraft(chatId, key),
      },
      {
        initial: draft.recording,
        remove: () => store.removeRecordingDraft(chatId),
      },
      {
        send: (message) => this.dispatchMessage(message),
        sendRecording: (audio) => this.dispatchRecording(audio),
      },
    );
  }

  // Why `chat` wouldn't take a message of `text` and `photos`, or a
  // recording of `encodedLength` and `durationMillis`, null when unknown,
  // now: the send stepped and set aside. The chat is the caller's, so a
  // view checks against the one it shows.
  sendIssue(
    chat: Chat,
    message:
      | { kind: "text"; text: string; photos: readonly PhotoAttachment[] }
      | {
          kind: "recording";
          format: string;
          encodedLength: number;
          durationMillis: number | null;
        },
  ): string | null {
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
    const now = this.options.now();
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

  // Tells why a message wasn't sent: it stays in the draft.
  private reject(issue: string): SendOutcome {
    this.options.tell({ kind: "notice", title: NOT_SENT, reason: issue });
    return REFUSED;
  }
  // Tells that something couldn't be done, with the error behind it.
  private failed(message: string, cause: Error) {
    this.options.tell({ kind: "failure", message, cause });
  }

  // Runs a command that makes requests in the open chat; its refusal, or
  // null when it was taken.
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
      this.options.apiKey() === null
    )
      return NOT_CONNECTED;
    return this.openRuntime.dispatch(command);
  }

  // How a message chat `chatId` took is answered: "saved" once the write
  // of it commits, which takes it from the draft; "refused" when the chat
  // gives it back unsent. Until then the message is the draft's.
  private answered(chatId: string): Promise<SendOutcome> {
    return new Promise((resolve) => this.sending.set(chatId, resolve));
  }

  // Sends the open draft's text and photos, as saved, in the open chat.
  send(): Promise<TurnResult> {
    return this.current.draft.send();
  }
  private async dispatchMessage(message: DraftMessage): Promise<SendOutcome> {
    // Disposed while its text was saved, it is the draft's still.
    if (this.disposed) return REFUSED;
    if (this.options.apiKey() === null) return this.reject(NOT_CONNECTED);
    const runtime = this.openRuntime;
    const { text, photos } = message;
    const issue =
      photosIssue(photos) ??
      this.sendIssue(runtime.chat, { kind: "text", text, photos });
    if (issue !== null) return this.reject(issue);
    runtime.addThumbnails(
      Object.fromEntries(photos.map((photo) => [photo.key, photo.thumbnail])),
    );
    const refused =
      runtime.dispatch({ kind: "begin-send", message: "text" }) ??
      runtime.dispatch({
        kind: "send",
        text: text.trim(),
        photos: photos.map(messagePhoto),
      });
    if (refused !== null) runtime.dispatch({ kind: "unsent" });
    return refused !== null
      ? this.reject(refused)
      : this.answered(runtime.view.getState().id);
  }

  // Saves a recording as the open draft's, to be sent with
  // `sendRecording`: false when the chat wouldn't take it or it couldn't
  // be saved, which is published.
  async stageRecording(audio: AudioInput): Promise<boolean> {
    if (this.options.apiKey() === null) {
      this.reject(NOT_CONNECTED);
      return false;
    }
    const valid = capture([Error], () => validateAudioPayload(audio));
    if (!valid.ok) {
      this.reject(valid.error.message);
      return false;
    }
    const durationMillis = audio.durationMillis ?? null;
    const issue = this.sendIssue(this.openRuntime.chat, {
      kind: "recording",
      format: audio.format,
      encodedLength: audio.data.length,
      durationMillis,
    });
    if (issue !== null) {
      this.reject(issue);
      return false;
    }
    const draft = this.current.draft;
    const staged = await captureAsync([Error], () =>
      this.options.store.stageRecording(draft.chatId, audio.data, {
        format: audio.format,
        durationMillis,
        levels:
          audio.levels !== undefined ? summarizeLevels(audio.levels) : null,
      }),
    );
    if (!staged.ok) {
      this.failed(RECORDING_UNSAVED, staged.error);
      return false;
    }
    draft.showRecording(staged.value);
    return true;
  }

  // Sends the open draft's recording, saved already, so its bytes are
  // stored once however often it is sent.
  sendRecording(): Promise<TurnResult> {
    return this.current.draft.sendRecording();
  }
  private async dispatchRecording(audio: AudioRef): Promise<SendOutcome> {
    // Disposed while the draft's text was saved, it is the draft's still.
    if (this.disposed) return REFUSED;
    if (this.options.apiKey() === null) return this.reject(NOT_CONNECTED);
    const runtime = this.openRuntime;
    const refused =
      runtime.dispatch({ kind: "begin-send", message: "recording" }) ??
      runtime.dispatch({ kind: "send-recording", audio });
    if (refused !== null) runtime.dispatch({ kind: "unsent" });
    return refused !== null
      ? this.reject(refused)
      : this.answered(runtime.view.getState().id);
  }

  // Saves the open chat's model and gives it to its machine: false when it
  // can't be changed now, which is told. A failed save rejects; the caller
  // shows that.
  async chooseModel(model: string): Promise<boolean> {
    if (this.disposed || this.current.busy) return this.refuse(BUSY);
    const runtime = this.openRuntime;
    const reason = refusal(runtime.chat, "change-model");
    if (reason !== null) return this.refuse(reason);
    const chatId = runtime.view.getState().id;
    this.publish({ busy: true });
    try {
      await this.options.store.setSelectedModel(chatId, model);
    } finally {
      this.publish({ busy: false });
    }
    if (runtime.chat.log.length === 0) this.chosen.set(chatId, model);
    const refused = runtime.dispatch({
      kind: "change-model",
      model: this.facts(model),
    });
    return refused !== null ? this.refuse(refused) : true;
  }
  private refuse(text: string) {
    this.options.tell({ kind: "note", text });
    return false;
  }

  // What a model takes may have changed: the catalog loaded, or the default
  // model changed. Every chat is told what is known of its model now.
  inputsChanged() {
    for (const [id, runtime] of this.runtimes) {
      const { chat } = runtime;
      const model =
        chat.log.length > 0
          ? chat.model.id
          : this.modelOf(chat.log, id, this.chosen.get(id) ?? null);
      const facts = this.facts(model);
      // A chat with nothing in it yet answers with the default model.
      if (model !== chat.model.id)
        runtime.dispatch({ kind: "change-model", model: facts });
      else runtime.dispatch({ kind: "capabilities", model: facts });
    }
  }

  // A photo whole, of a message or of the draft.
  readPhoto(reference: PhotoReference) {
    return this.options.store.readPhoto(reference);
  }

  // What the model is given from compaction `index` of the open chat on,
  // with its media.
  async shownFrom(log: Log, index: number) {
    return providerMessages(replyRequest(log.slice(0, index + 1)), (keys) =>
      this.options.store.readMedia(keys),
    );
  }

  async flushDraft() {
    const flushed = await this.current.draft.flush();
    if (!flushed.ok) this.failed(DRAFT_UNSAVED, flushed.error.cause);
    return flushed.ok;
  }

  private open(workspace: Workspace) {
    this.applyList(workspace);
    const runtime = this.runtimeFor(workspace.chat);
    // Returning to a kept draft uses its newest edits, not older storage.
    const kept = this.retained.get(workspace.chat.id);
    if (kept !== undefined) {
      this.retained.delete(workspace.chat.id);
      kept.suspended = false;
    }
    this.publish({
      open: runtime.view,
      draft: kept ?? this.createDraft(workspace.chat.id, workspace.draft),
      chats: workspace.chats,
      chatsFailure: null,
    });
  }

  // Opens a chat; null opens the new chat. A chat whose runtime is going on
  // opens as it is, ahead of storage. False when another change is being
  // saved or the chat couldn't be opened, which is published.
  async select(id: string | null) {
    if (this.disposed || this.current.busy) return false;
    const previous = this.current.draft;
    previous.suspended = true;
    this.publish({ busy: true, openFailure: null });
    try {
      const opened = await captureAsync([Error], async () => {
        // A failed draft save does not block navigation; the draft is kept, as
        // one whose message is being sent is.
        const flushed = await previous.flush();
        const kept = !flushed.ok || previous.sending;
        const { store } = this.options;
        const workspace = await (id === null
          ? store.activateNew()
          : store.activate(id));
        if (kept) this.retained.set(previous.chatId, previous);
        else previous.close();
        this.open(workspace);
        if (!flushed.ok && this.retained.get(previous.chatId) === previous)
          this.failed(KEPT_DRAFT_UNSAVED, flushed.error.cause);
      });
      if (opened.ok) return true;
      console.error("Couldn’t open the chat.", opened.error);
      previous.suspended = false;
      this.publish({ openFailure: { id, error: opened.error } });
      return false;
    } finally {
      this.publish({ busy: false });
    }
  }

  // Lists the saved chats. Startup opens the new chat without waiting for
  // this; a newer list from any write supersedes the result.
  async loadChats() {
    if (this.disposed) return;
    const read = await captureAsync([Error], async () => {
      const list = await this.options.store.readChats();
      if (!this.disposed) this.applyList(list);
    });
    if (!read.ok && !this.disposed) this.publish({ chatsFailure: read.error });
  }

  // Puts away the chat that couldn't be opened; the open chat stays.
  closeOpenFailure() {
    this.publish({ openFailure: null });
  }

  // Deletes a chat once its runtime has stopped, so nothing it was doing
  // can write it again.
  async remove(id: string) {
    if (this.disposed || this.current.busy) return false;
    this.publish({ busy: true });
    const previous = this.current.draft;
    const deletingCurrent = previous.chatId === id;
    if (deletingCurrent) previous.suspended = true;
    // Cleared however it ends, a throw that escapes the capture included.
    let deleted = false;
    try {
      const removed = await captureAsync([Error], async () => {
        const runtime = this.runtimes.get(id);
        await runtime?.settle();
        const replacement = await this.options.store.remove(id);
        deleted = true;
        this.runtimes.delete(id);
        this.chosen.delete(id);
        // A send from a deleted chat is never answered; its composer is gone.
        this.sending.delete(id);
        await runtime?.dispose();
        this.refreshRunning();
        const kept = this.retained.get(id);
        if (kept !== undefined) {
          kept.close();
          this.retained.delete(id);
        }
        if (deletingCurrent) {
          previous.close();
          this.open(replacement);
        } else this.applyList(replacement);
      });
      if (removed.ok) return true;
      this.failed(NOT_REMOVED, removed.error);
      return false;
    } finally {
      this.publish({ busy: false });
      if (deletingCurrent && !deleted) previous.suspended = false;
    }
  }

  async dispose() {
    this.disposed = true;
    for (const runtime of this.runtimes.values()) await runtime.dispose();
    this.runtimes.clear();
    // A message no write took is given back; it never left its draft.
    for (const id of [...this.sending.keys()]) this.answer(id, REFUSED);
    await this.flushDraft();
    this.current.draft.close();
    // A kept draft that still can't be saved is lost: nothing is left
    // open to tell, so it is only logged.
    for (const draft of this.retained.values()) {
      const flushed = await draft.flush();
      if (!flushed.ok)
        console.error("Couldn’t save a kept draft.", flushed.error.cause);
      draft.close();
    }
    this.retained.clear();
  }
}
