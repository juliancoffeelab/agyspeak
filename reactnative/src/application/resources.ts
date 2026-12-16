import type { QueryClient } from "@tanstack/react-query";
import { fetch as streamingFetch } from "expo/fetch";
import { randomUUID } from "expo-crypto";
import { File } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { AppState } from "react-native";

import {
  audioInputIssue,
  imageInputIssue,
} from "../features/chat/runtime/capability";
import { loadTokenizer } from "../features/chat/runtime/compaction";
import { ChatWorkspace, type Told } from "../features/chat/runtime/workspace";
import {
  recoverRecordings,
  type RecordingFiles,
} from "../features/chat/runtime/recordings";
import { removeFile } from "../device/files";
import { ChatRepository } from "../features/chat/storage/repository";
import { orderedDatabase, type OrderedDatabase } from "../storage/database";
import { createAudioArbiter, type AudioArbiter } from "../device/audio";
import { createDeviceSpeech } from "../device/speech/deviceSpeech";
import {
  createResponseSpeech,
  type ResponseSpeech,
} from "../features/chat/runtime/responseSpeech";
import type { SpeechSession } from "../device/speech/SpeechSession";
import { speechVoicesQuery } from "../device/speech/voices";
import { captureAsync, discard, orThrow } from "../utils/result";
import {
  createOpenRouterConnection,
  type OpenRouterConnection,
} from "../connections/openrouter";
import {
  createPreferences,
  readPreferences,
  type PreferencesOwner,
} from "../preferences/preferences";
import {
  answeringModel,
  modelReasoning,
  contextLength,
  replyTokenLimit,
  type RouterModel,
} from "../providers/openrouter/metadata";
import {
  discardUsage,
  MODEL_CATALOG_KEY,
  modelCatalogQuery,
  routerUsageQuery,
} from "../providers/openrouter/queries";
import { catalogStorage } from "../providers/openrouter/catalogFile";
import { completeReply } from "../providers/openrouter/transport";
import { openHistory } from "../storage/historyMigration";
import { systemLanguage } from "../device/locale";
import { notify } from "../ui/notice/ConfirmDialog";
import { showToast } from "../ui/notice/Toast";

export type AppResources = {
  connection: OpenRouterConnection;
  preferences: PreferencesOwner;
  chat: ChatWorkspace;
  audio: AudioArbiter;
  speech: SpeechSession;
  responseSpeech: ResponseSpeech;
};
// What Settings needs, open before the chat is hydrated.
export type CoreResources = Pick<AppResources, "connection" | "preferences">;

const secure = {
  get: (key: string) => SecureStore.getItemAsync(key),
  set: (key: string, value: string) => SecureStore.setItemAsync(key, value),
};

// Construct every app resource once. `onCore` receives the connection, whose
// key may still be reading, and the preferences as soon as the history
// database is migrated and they are read, before the chat is hydrated. The
// returned dispose stops work, flushes drafts and closes storage in order. A failure retires the connection and closes
// storage before rejecting, so a retry starts only after accepted saves are
// durable.
export async function openResources(
  queryClient: QueryClient,
  onCore: (core: CoreResources) => void,
) {
  // The database a failure must close, once it is open.
  let opened: OrderedDatabase | null = null;
  // The key is read while the database opens; only credential actions wait
  // for it.
  const connection = createOpenRouterConnection(secure);
  try {
    const { openDatabaseAsync } = await import("expo-sqlite");
    const native = await openDatabaseAsync("chat-history.db", {
      useNewConnection: true,
    });
    const db = orderedDatabase(native);
    opened = db;
    // Runs before any other storage access. The copy made before an upgrade
    // replaces the one the previous upgrade left.
    const backup = `${native.databasePath}.before-upgrade`;
    await db.run((database) =>
      openHistory(database, { systemLanguage: systemLanguage() }, () => {
        const previous = new File(`file://${backup}`);
        if (previous.exists) previous.delete();
        return backup;
      }),
    );
    const preferences = createPreferences(db, await readPreferences(db));
    onCore({ connection, preferences });
    // Warm predictable metadata in the background through the queries its
    // consumers use; they show any failure and retry it.
    void captureAsync([Error], () =>
      queryClient.query(modelCatalogQuery(catalogStorage, fetch)),
    ).then((warmed) =>
      discard(
        warmed,
        "The model pickers show the catalog's failure and retry it.",
      ),
    );
    void connection.read().then(() => {
      const credential = connection.capture();
      if (credential !== null)
        void captureAsync([Error], () =>
          queryClient.query(routerUsageQuery(credential, fetch)),
        ).then((warmed) =>
          discard(
            warmed,
            "The spending section shows a usage failure and refreshes it.",
          ),
        );
    });
    // The tokenizer loads beside the chat's storage, which sizing waits for.
    // Its outcome is read once storage is ready; a storage failure first
    // leaves it unread.
    const tokenizer = captureAsync([Error], () => loadTokenizer());
    const store = new ChatRepository(db, randomUUID);
    await store.initialize();
    orThrow(await tokenizer);
    const tell = (told: Told) => {
      if (told.kind === "notice")
        notify({ title: told.title, reason: told.reason });
      else showToast(told);
    };
    const files: RecordingFiles = {
      exists: (uri) => new File(uri).exists,
      read: (uri) => new File(uri).base64(),
      remove: removeFile,
    };
    // A recording a draft holds in its file is saved before its chat opens.
    await recoverRecordings(store, files, tell);
    const catalog = () =>
      queryClient.getQueryData<RouterModel[]>(MODEL_CATALOG_KEY);
    const controller = new ChatWorkspace({
      store,
      newChat: await store.readNewChat(),
      reply: (messages, request, signal, onText, onThinking) =>
        completeReply(
          messages,
          request,
          signal,
          onText,
          onThinking,
          streamingFetch,
        ),
      apiKey: () => connection.capture()?.apiKey ?? null,
      defaultModel: () => preferences.state.getState().defaultModel,
      models: {
        answering: (model) => answeringModel(model, catalog()),
        contextLength: (model) => contextLength(model, catalog()),
        maxOutput: (model) => replyTokenLimit(model, catalog()),
        reasoning: (model) => modelReasoning(model, catalog()),
        audioIssue: (model) => audioInputIssue(model, catalog()),
        imageIssue: (model) => imageInputIssue(model, catalog()),
      },
      tell,
      files,
      now: Date.now,
    });
    // The saved chats are listed after the new chat opens; History shows
    // their loading or failure.
    void controller.loadChats();
    const audio = createAudioArbiter();
    const speech = createDeviceSpeech({
      audio,
      voices: () => queryClient.query(speechVoicesQuery),
      forgetVoices: () =>
        void queryClient.invalidateQueries({
          queryKey: speechVoicesQuery.queryKey,
          refetchType: "none",
        }),
      refused: (text) => showToast({ kind: "note", text }),
      failed: (message, cause) =>
        showToast({ kind: "failure", message, cause }),
    });
    const responseSpeech = createResponseSpeech({
      speech,
      defaultLanguage: () => preferences.state.getState().speechLanguage,
      refused: (text) => showToast({ kind: "note", text }),
    });
    void captureAsync([Error], () => queryClient.query(speechVoicesQuery)).then(
      (warmed) =>
        discard(
          warmed,
          "The language picker shows a voices failure and retries it.",
        ),
    );
    const resources: AppResources = {
      connection,
      preferences,
      chat: controller,
      audio,
      speech,
      responseSpeech,
    };
    const background = AppState.addEventListener("change", (status) => {
      if (status !== "active") void controller.flushDrafts();
    });
    // What a model takes is read from the catalog, and a chat without its
    // own model answers with the default.
    let known = catalog();
    const catalogLoaded = queryClient.getQueryCache().subscribe(() => {
      if (catalog() === known) return;
      known = catalog();
      controller.inputsChanged();
    });
    const defaultModel = preferences.state.subscribe((state, previous) => {
      if (state.defaultModel !== previous.defaultModel)
        controller.inputsChanged();
    });
    // Usage cached for a replaced credential is never shown again.
    const replacedKey = connection.state.subscribe(({ revision }) =>
      discardUsage(queryClient, connection.lifetime, revision),
    );
    return {
      resources,
      async dispose() {
        background.remove();
        catalogLoaded();
        defaultModel();
        replacedKey();
        await speech.stop();
        try {
          await connection.retire();
          await controller.dispose();
        } finally {
          discardUsage(queryClient, connection.lifetime, null);
          await db.close();
        }
      },
    };
  } catch (cause) {
    // The connection refuses later saves at once and settles the accepted
    // ones; closing storage does the same for everything in the database.
    await connection.retire();
    discardUsage(queryClient, connection.lifetime, null);
    await opened?.close();
    throw cause;
  }
}
