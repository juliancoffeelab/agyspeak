import { createStore, type StoreApi } from "zustand/vanilla";

import { providerMessages } from "./chatRuntime.ts";
import { replyRequest, type Log, type ModelFacts } from "./log.ts";
import {
  ChatSession,
  BUSY,
  DRAFT_UNSAVED,
  unsavedTold,
  type Told,
} from "./session.ts";
import type { Flushed } from "./PersistentDraft.ts";
import type { RecordingFiles } from "./recordings.ts";
import type {
  ChatList,
  ChatRepository,
  Conversation,
  DraftContents,
  NewChat,
  Workspace,
} from "../storage/repository.ts";
import type { ChatSummary, PhotoReference } from "../storage/contracts.ts";
import type { StreamReply } from "../../../providers/openrouter/transport.ts";
import type { Reasoning } from "../../../providers/openrouter/reasoning.ts";
import { captureAsync } from "../../../utils/result.ts";

// The chats this app session works with: the list, one session for each
// chat opened, which goes on while another is open, and which of them is
// open. What a chat does is its session's; this only opens and deletes.

export type { Told } from "./session.ts";

const KEPT_DRAFT_UNSAVED =
  "Couldn’t save the message you were typing in that chat. Leaving the app will lose it.";
const NOT_REMOVED = "Couldn’t delete that chat. Please try again.";

export type WorkspaceState = {
  // Null until the chats are first read.
  chats: ChatSummary[] | null;
  // The open chat's session.
  open: ChatSession;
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

export type ModelInfo = {
  // The model that answers requests to it now (see `answeringModel`).
  answering: (model: string) => string;
  contextLength: (model: string) => number | null;
  maxOutput: (model: string) => number;
  reasoning: (model: string) => Reasoning;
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
  files: RecordingFiles;
};

const RUNNING = ["making-room", "writing", "compacting", "continuing"];

export class ChatWorkspace {
  readonly state: StoreApi<WorkspaceState>;
  private readonly options: WorkspaceOptions;
  private readonly sessions = new Map<string, ChatSession>();
  private draftKey = 0;
  private chatsSeq = 0;
  private disposed = false;

  constructor(options: WorkspaceOptions) {
    this.options = options;
    const { newChat } = options;
    const open = this.sessionFor(
      {
        id: newChat.id,
        log: [],
        selectedModel: newChat.selectedModel,
        reasoningLevel: newChat.reasoningLevel,
        thumbnails: {},
      },
      newChat.draft,
    );
    this.state = createStore<WorkspaceState>()(() => ({
      chats: null,
      open,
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

  // What is known of `model` as far as requests are concerned.
  facts(model: string): ModelFacts {
    const { models } = this.options;
    return {
      id: model,
      answering: models.answering(model),
      contextLength: models.contextLength(model),
      maxOutput: models.maxOutput(model),
      reasoning: models.reasoning(model),
      issues: {
        audio: models.audioIssue(model),
        image: models.imageIssue(model),
      },
    };
  }

  // The chat's session; one going on is the chat as it is, ahead of
  // storage.
  private sessionFor(conversation: Conversation, draft: DraftContents) {
    const existing = this.sessions.get(conversation.id);
    if (existing !== undefined) return existing;
    const { options } = this;
    const session = new ChatSession(conversation, draft, ++this.draftKey, {
      store: options.store,
      reply: options.reply,
      apiKey: options.apiKey,
      defaultModel: options.defaultModel,
      facts: (model) => this.facts(model),
      now: options.now,
      tell: options.tell,
      files: options.files,
      onList: (list) => this.applyList(list),
      onPhase: () => this.refreshRunning(),
      hold: () => {
        if (this.disposed || this.current.busy) return null;
        this.publish({ busy: true });
        return () => this.publish({ busy: false });
      },
    });
    this.sessions.set(conversation.id, session);
    return session;
  }

  private refreshRunning() {
    const running = [...this.sessions.values()]
      .filter((session) => RUNNING.includes(session.chat.phase.kind))
      .map((session) => session.id);
    if (running.join() !== this.current.running.join())
      this.publish({ running });
  }

  private applyList(list: ChatList) {
    if (list.seq <= this.chatsSeq) return;
    this.chatsSeq = list.seq;
    this.publish({ chats: list.chats, chatsFailure: null });
  }

  private failed(message: string, cause: Error) {
    this.options.tell({ kind: "failure", message, cause });
  }
  // Tells what a save of a draft left unsaved, as of the open chat's
  // draft or another's.
  private unsaved(flushed: Flushed, open: boolean) {
    if (flushed.ok) return;
    const text = open ? DRAFT_UNSAVED : KEPT_DRAFT_UNSAVED;
    for (const failure of flushed.error)
      this.options.tell(unsavedTold(failure, text));
  }

  // What a model takes may have changed: the catalog loaded, or the default
  // model changed. Every chat is told what is known of its model now.
  inputsChanged() {
    for (const session of this.sessions.values()) session.inputsChanged();
  }

  // A photo whole, of a message or of the draft.
  readPhoto(reference: PhotoReference) {
    return this.options.store.readPhoto(reference);
  }

  // What the model is given from compaction `index` of a chat's log on,
  // with its media.
  async shownFrom(log: Log, index: number) {
    return providerMessages(replyRequest(log.slice(0, index + 1)), (keys) =>
      this.options.store.readMedia(keys),
    );
  }

  // Saves every chat's draft, as the app leaves the screen: whether all
  // were, each failure told.
  async flushDrafts() {
    let all = true;
    for (const session of [...this.sessions.values()]) {
      const flushed = await session.draft.flush();
      this.unsaved(flushed, session === this.current.open);
      all &&= flushed.ok;
    }
    return all;
  }

  private open(workspace: Workspace) {
    this.applyList(workspace);
    const session = this.sessionFor(workspace.chat, workspace.draft);
    session.resume();
    this.publish({ open: session, chats: workspace.chats, chatsFailure: null });
  }

  // Opens a chat; null opens the new chat. False when another change is
  // being saved or the chat couldn't be opened, which is published.
  async select(id: string | null) {
    if (this.disposed || this.current.busy) return false;
    const previous = this.current.open;
    previous.suspend();
    this.publish({ busy: true, openFailure: null });
    try {
      // A failed draft save does not block navigation: the draft stays
      // with its session, and is saved again as the chat is left or the
      // app closes. It is told whether or not another chat opens.
      const flushed = await previous.draft.flush();
      const opened = await captureAsync([Error], async () => {
        const { store } = this.options;
        const workspace = await (id === null
          ? store.activateNew()
          : store.activate(id));
        this.open(workspace);
      });
      this.unsaved(flushed, this.current.open === previous);
      if (opened.ok) return true;
      console.error("Couldn’t open the chat.", opened.error);
      previous.resume();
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

  // Deletes a chat once its session has stopped, so nothing it was doing
  // can write it again. A chat with a message being made ready to send is
  // refused, which is told: the message is to be sent there, or given back.
  async remove(id: string) {
    if (this.disposed || this.current.busy) return false;
    const session = this.sessions.get(id) ?? null;
    if (session?.sending === true) {
      this.options.tell({ kind: "note", text: BUSY });
      return false;
    }
    this.publish({ busy: true });
    session?.suspend();
    // Cleared however it ends, a throw that escapes the capture included.
    let deleted = false;
    try {
      const removed = await captureAsync([Error], async () => {
        await session?.settle();
        const replacement = await this.options.store.remove(id);
        deleted = true;
        this.sessions.delete(id);
        if (session !== null && this.current.open === session)
          this.open(replacement);
        else this.applyList(replacement);
        await session?.close();
        this.refreshRunning();
      });
      if (removed.ok) return true;
      this.failed(NOT_REMOVED, removed.error);
      return false;
    } finally {
      this.publish({ busy: false });
      if (!deleted) session?.resume();
    }
  }

  // Closes every chat, saving its draft. A draft that can't be saved is
  // told, the open chat's or another's.
  async dispose() {
    this.disposed = true;
    const open = this.current.open;
    for (const session of this.sessions.values())
      this.unsaved(await session.dispose(), session === open);
    this.sessions.clear();
  }
}
