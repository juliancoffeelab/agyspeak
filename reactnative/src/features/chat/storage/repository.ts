import type { SQLiteDatabase } from "expo-sqlite";
import { z } from "zod";

import { historyEntry, type HistoryRows } from "../../../migrations/index.ts";
import type { Connection, OrderedDatabase } from "../../../storage/database.ts";
import type { AudioRef, Entry, Log, UserEntry } from "../runtime/log.ts";
import type {
  PhotoInput,
  PhotoAttachment,
  PhotoReference,
  ChatSummary,
  KeptRecording,
} from "./contracts.ts";
import { MissingChatError, summarizeDraft } from "./contracts.ts";
import { present } from "../../../utils/invariant.ts";
import {
  encodedLength,
  megabytes,
  MAX_PHOTO_BYTES,
  MAX_PHOTOS,
} from "../../../providers/openrouter/transport.ts";

type Reader = Pick<SQLiteDatabase, "getFirstAsync" | "getAllAsync">;
// The named columns of a table's row at the current schema version.
type Row<T extends keyof HistoryRows, K extends keyof HistoryRows[T]> = Pick<
  HistoryRows[T],
  K
>;

type PhotoRow = Row<
  "draft_photos",
  "media_id" | "width" | "height" | "encoded_length"
> & { thumbnail: string };
const toAttachment = (row: PhotoRow): PhotoAttachment => ({
  key: String(row.media_id),
  thumbnail: row.thumbnail,
  width: row.width,
  height: row.height,
  encodedLength: row.encoded_length,
});

type RecordingRow = Row<
  "draft_recordings",
  | "file"
  | "media_id"
  | "format"
  | "encoded_length"
  | "duration_millis"
  | "levels"
>;
const RECORDING_COLUMNS =
  "file, media_id, format, encoded_length, duration_millis, levels";
// A recording's loudness bars, stored as JSON.
const levels = z.array(z.number());
// Why a recording row without a file has its bytes' facts.
const SAVED_ROW = "A recording row names its file or its saved bytes.";
const toRecording = (row: RecordingRow): DraftRecording => {
  const facts = {
    format: row.format,
    durationMillis: row.duration_millis,
    levels: row.levels === null ? null : levels.parse(JSON.parse(row.levels)),
  };
  return row.file !== null
    ? { kind: "file", kept: { file: row.file, ...facts } }
    : {
        kind: "saved",
        audio: {
          key: String(present(row.media_id, SAVED_ROW)),
          encodedLength: present(row.encoded_length, SAVED_ROW),
          ...facts,
        },
      };
};

// The recording a draft holds: its bytes saved, as the message sending it
// will name them, or still only in its file.
export type DraftRecording =
  { kind: "saved"; audio: AudioRef } | { kind: "file"; kept: KeptRecording };
// A draft's recording still in its file.
export type KeptDraftRecording = { chatId: string; kept: KeptRecording };

// What a chat's draft holds: its text, its photos, and the recording a
// message sending it is made of until that message is written, or that was
// given back unsent.
export type DraftContents = {
  text: string;
  photos: PhotoAttachment[];
  recording: DraftRecording | null;
};

// One chat as storage committed it: its log, checked against the stored
// format, and the thumbnails of the photos it holds, by key.
export type Conversation = {
  id: string;
  log: Log;
  selectedModel: string | null;
  // The reasoning level chosen for the chat, or null when none was.
  reasoningLevel: string | null;
  thumbnails: Record<string, string>;
};
// Results name the records they affect. `seq` orders results by when their
// operation ran, so a caller can reject a read older than one it applied.
export type ChatList = { seq: number; chats: ChatSummary[] };
// What a write of a chat's log left: the list of chats, and the chat's
// draft, both read in the write's transaction.
export type WrittenLog = { list: ChatList; draft: DraftContents };
export type NewChat = {
  id: string;
  selectedModel: string | null;
  reasoningLevel: string | null;
  draft: DraftContents;
};
export type Workspace = ChatList & {
  chat: Conversation;
  draft: DraftContents;
};
// A stored entry's body, read at the boundary: malformed JSON or a shape
// this version doesn't write is rejected.
function parseEntry(body: string, position: number): Entry {
  const parsed = historyEntry.safeParse(JSON.parse(body));
  if (!parsed.success)
    throw new Error(
      `Entry ${position} isn’t one this version saves: ${parsed.error.message}`,
    );
  return parsed.data;
}

// The new chat is the chat with no entries yet. It is a row like any other,
// so its draft, photos and model are stored the way a saved chat's are; its
// first message gives it a title. At most one is made at a time.
export class ChatRepository {
  private readonly db: OrderedDatabase;
  private readonly createId: () => string;
  private sequence = 0;
  constructor(db: OrderedDatabase, createId: () => string) {
    this.db = db;
    this.createId = createId;
  }

  private async newChatId(tx: Connection): Promise<string> {
    const existing = await tx.getFirstAsync<Row<"chats", "id">>(
      `SELECT id FROM chats c
        WHERE NOT EXISTS (SELECT 1 FROM entries WHERE chat_id = c.id)
        ORDER BY rowid DESC LIMIT 1`,
    );
    if (existing !== null) return existing.id;
    const id = this.createId();
    await tx.runAsync(
      "INSERT INTO chats (id, title, updated_at, selected_model) VALUES (?, '', 0, NULL)",
      id,
    );
    return id;
  }

  // Runs after the database upgrade: deletes media no entry or draft
  // names, saved for a message that was never sent or whose entry was
  // dropped.
  initialize() {
    return this.db.run(async (db) => {
      await db.runAsync(
        `DELETE FROM media WHERE CAST(id AS TEXT) NOT IN (
          SELECT json_extract(body, '$.audio.key') FROM entries
            WHERE json_extract(body, '$.audio.key') IS NOT NULL
          UNION ALL
          SELECT json_extract(photo.value, '$.key')
            FROM entries, json_each(entries.body, '$.photos') AS photo
          UNION ALL
          SELECT CAST(media_id AS TEXT) FROM draft_recordings
            WHERE media_id IS NOT NULL
          UNION ALL
          SELECT CAST(media_id AS TEXT) FROM draft_photos
        )`,
      );
    });
  }

  // What startup opens: the new chat's model choice and draft, without the
  // list of chats, which `readChats` reads separately.
  readNewChat(): Promise<NewChat> {
    return this.transaction(async (tx) => {
      const id = await this.newChatId(tx);
      const chat = await tx.getFirstAsync<
        Row<"chats", "selected_model" | "reasoning_level">
      >("SELECT selected_model, reasoning_level FROM chats WHERE id = ?", id);
      return {
        id,
        selectedModel: chat?.selected_model ?? null,
        reasoningLevel: chat?.reasoning_level ?? null,
        draft: await this.readDraftContents(tx, id),
      };
    });
  }

  // The new chat first, then the saved chats, newest first; ordered with
  // every update's list by `seq`.
  readChats(): Promise<ChatList> {
    return this.db.run((db) => this.readList(db));
  }

  private async readList(db: Reader): Promise<ChatList> {
    return { seq: ++this.sequence, chats: await this.readChatsFrom(db) };
  }

  private async readChatsFrom(db: Reader): Promise<ChatSummary[]> {
    const rows = await db.getAllAsync<
      Row<"chats", "id" | "title" | "updated_at"> & {
        saved: number;
        preview: string;
        draft_text: string;
        draft_photos: number;
        draft_recording: number;
      }
    >(`
      SELECT c.id, c.title, c.updated_at,
        EXISTS (SELECT 1 FROM entries WHERE chat_id = c.id) AS saved,
        COALESCE((SELECT json_extract(body, '$.text') FROM entries
          WHERE chat_id = c.id AND json_extract(body, '$.kind') != 'compaction'
            AND json_extract(body, '$.text') != ''
          ORDER BY position DESC LIMIT 1), '') AS preview,
        COALESCE((SELECT text FROM drafts WHERE chat_key = c.id), '') AS draft_text,
        (SELECT COUNT(*) FROM draft_photos WHERE chat_key = c.id) AS draft_photos,
        EXISTS (SELECT 1 FROM draft_recordings WHERE chat_key = c.id) AS draft_recording
      FROM chats c ORDER BY saved, c.updated_at DESC, c.rowid DESC
    `);
    return rows.map((row) => ({
      id: row.id,
      title: row.saved ? row.title : null,
      updatedAt: row.updated_at,
      preview: row.preview,
      draft: summarizeDraft({
        text: row.draft_text,
        photos: row.draft_photos,
        recording: row.draft_recording === 1,
      }),
    }));
  }

  private async readConversation(
    db: Reader,
    id: string,
  ): Promise<Conversation> {
    const chat = await db.getFirstAsync<
      Row<"chats", "selected_model" | "reasoning_level">
    >("SELECT selected_model, reasoning_level FROM chats WHERE id = ?", id);
    if (chat === null) throw new MissingChatError();
    const rows = await db.getAllAsync<Row<"entries", "position" | "body">>(
      "SELECT position, body FROM entries WHERE chat_id = ? ORDER BY position",
      id,
    );
    const log = rows.map((row, index) => {
      if (row.position !== index)
        throw new Error(`Entry ${index} is missing from this chat.`);
      return parseEntry(row.body, index);
    });
    // The query keeps only rows with a thumbnail.
    const thumbnails = await db.getAllAsync<
      Row<"media", "id"> & { thumbnail: string }
    >(
      "SELECT id, thumbnail FROM media WHERE chat_id = ? AND thumbnail IS NOT NULL",
      id,
    );
    return {
      id,
      log,
      selectedModel: chat.selected_model,
      reasoningLevel: chat.reasoning_level,
      thumbnails: Object.fromEntries(
        thumbnails.map((row) => [String(row.id), row.thumbnail]),
      ),
    };
  }

  // Mutations and the result they return succeed or roll back together.
  // Throws `MissingChatError` unless chat `chatId` is saved.
  private async requireChat(tx: Connection, chatId: string) {
    const chat = await tx.getFirstAsync<Row<"chats", "id">>(
      "SELECT id FROM chats WHERE id = ?",
      chatId,
    );
    if (chat === null) throw new MissingChatError();
  }

  private transaction<T>(action: (tx: Connection) => Promise<T>) {
    return this.db.run(async (db) => {
      let result: { value: T } | undefined;
      await db.withExclusiveTransactionAsync(async (tx) => {
        result = { value: await action(tx) };
      });
      if (result === undefined)
        throw new Error("Transaction produced no result");
      return result.value;
    });
  }

  // The saved log of chat `chatId` becomes its first `keep` entries, then
  // `entries`, in one transaction, each checked as a read checks it: one
  // the app couldn't read back fails the write. The message `sent` from
  // the draft is taken from it: its text, unless it is a recording, and
  // its photos, each of which must be that draft's, else the write fails. A
  // chat's first message titles it and fixes the model it was sent with,
  // `model`. It resolves with what the draft holds after it.
  writeLog(
    chatId: string,
    keep: number,
    entries: readonly Entry[],
    sent: UserEntry | null,
    model: string,
    now: number,
  ): Promise<WrittenLog> {
    return this.transaction(async (tx) => {
      const bodies = entries.map((entry, offset) => {
        const body = JSON.stringify(entry);
        parseEntry(body, keep + offset);
        return body;
      });
      const chat = await tx.getFirstAsync<{ count: number }>(
        "SELECT (SELECT COUNT(*) FROM entries WHERE chat_id = c.id) AS count FROM chats c WHERE c.id = ?",
        chatId,
      );
      if (chat === null) throw new MissingChatError();
      if (chat.count < keep)
        throw new Error("The saved chat is shorter than what it keeps.");
      await tx.runAsync(
        "DELETE FROM entries WHERE chat_id = ? AND position >= ?",
        chatId,
        keep,
      );
      for (const [offset, body] of bodies.entries())
        await tx.runAsync(
          "INSERT INTO entries (chat_id, position, body) VALUES (?, ?, ?)",
          chatId,
          keep + offset,
          body,
        );
      if (sent !== null && sent.audio === null)
        await tx.runAsync("DELETE FROM drafts WHERE chat_key = ?", chatId);
      // The message is its recording's and photos' place now, and its
      // draft's no more. Media this chat's draft doesn't hold isn't its to
      // send.
      const taken = async (table: string, key: string) => {
        const removed = await tx.runAsync(
          `DELETE FROM ${table} WHERE chat_key = ? AND media_id = ?`,
          chatId,
          Number(key),
        );
        if (removed.changes !== 1)
          throw new Error("The message’s media isn’t in its chat’s draft.");
      };
      for (const photo of sent?.photos ?? [])
        await taken("draft_photos", photo.key);
      if (sent !== null && sent.audio !== null)
        await taken("draft_recordings", sent.audio.key);
      const first = entries.find((entry) => entry.kind === "user");
      if (chat.count === 0 && first?.kind === "user")
        await tx.runAsync(
          "UPDATE chats SET updated_at = ?, title = ?, selected_model = ? WHERE id = ?",
          now,
          (
            first.text ||
            (first.audio !== null ? "Voice message" : "Photo message")
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 70),
          model,
          chatId,
        );
      else
        await tx.runAsync(
          "UPDATE chats SET updated_at = ? WHERE id = ?",
          now,
          chatId,
        );
      return {
        list: await this.readList(tx),
        draft: await this.readDraftContents(tx, chatId),
      };
    });
  }

  // Makes the recording in `kept.file` the draft's, from the moment it
  // ended: the file stays where it is until `saveRecording` has its bytes.
  // A draft holds one recording.
  keepRecording(chatId: string, kept: KeptRecording): Promise<void> {
    return this.transaction(async (tx) => {
      await this.requireChat(tx, chatId);
      await tx.runAsync(
        `INSERT INTO draft_recordings
          (chat_key, file, media_id, format, encoded_length, duration_millis, levels)
          VALUES (?, ?, NULL, ?, NULL, ?, ?)`,
        chatId,
        kept.file,
        kept.format,
        kept.durationMillis,
        kept.levels === null ? null : JSON.stringify(kept.levels),
      );
    });
  }

  // Saves the bytes of the draft's recording in `kept.file`, `data`, for a
  // message about to send it; it stays the draft's until the message's
  // write takes it (see `writeLog`). Its file may not have been written as
  // the draft's yet. Once this commits, the file holds nothing the draft
  // needs.
  saveRecording(
    chatId: string,
    kept: KeptRecording,
    data: string,
  ): Promise<AudioRef> {
    return this.transaction(async (tx) => {
      await this.requireChat(tx, chatId);
      const held = await tx.getFirstAsync<Row<"draft_recordings", "file">>(
        "SELECT file FROM draft_recordings WHERE chat_key = ?",
        chatId,
      );
      if (held !== null && held.file !== kept.file)
        throw new Error("The draft holds another recording.");
      const media = await tx.runAsync(
        "INSERT INTO media (chat_id, data, thumbnail) VALUES (?, ?, NULL)",
        chatId,
        data,
      );
      await tx.runAsync(
        "DELETE FROM draft_recordings WHERE chat_key = ?",
        chatId,
      );
      await tx.runAsync(
        `INSERT INTO draft_recordings
          (chat_key, file, media_id, format, encoded_length, duration_millis, levels)
          VALUES (?, NULL, ?, ?, ?, ?, ?)`,
        chatId,
        media.lastInsertRowId,
        kept.format,
        data.length,
        kept.durationMillis,
        kept.levels === null ? null : JSON.stringify(kept.levels),
      );
      const recording = await this.readRecordingDraftFrom(tx, chatId);
      if (recording?.kind !== "saved")
        throw new Error("The recording wasn’t saved.");
      return recording.audio;
    });
  }

  // Drops the draft's recording in `file`, whose file is gone; a draft
  // holding another is left as it is.
  dropKeptRecording(chatId: string, file: string): Promise<void> {
    return this.transaction(async (tx) => {
      await tx.runAsync(
        "DELETE FROM draft_recordings WHERE chat_key = ? AND file = ?",
        chatId,
        file,
      );
    });
  }

  // The drafts' recordings still only in their files.
  readKeptRecordings(): Promise<KeptDraftRecording[]> {
    return this.db.run(async (db) => {
      const rows = await db.getAllAsync<
        RecordingRow & Row<"draft_recordings", "chat_key">
      >(
        `SELECT chat_key, ${RECORDING_COLUMNS} FROM draft_recordings
          WHERE file IS NOT NULL ORDER BY chat_key`,
      );
      return rows.flatMap((row) => {
        const recording = toRecording(row);
        return recording.kind === "file"
          ? [{ chatId: row.chat_key, kept: recording.kept }]
          : [];
      });
    });
  }

  // Removes the draft's recording and its saved bytes; its file, if it is
  // still in one, is the caller's to delete once this commits.
  removeRecordingDraft(chatId: string): Promise<void> {
    return this.transaction(async (tx) => {
      await tx.runAsync(
        `DELETE FROM media WHERE id IN
          (SELECT media_id FROM draft_recordings WHERE chat_key = ?)`,
        chatId,
      );
      await tx.runAsync(
        "DELETE FROM draft_recordings WHERE chat_key = ?",
        chatId,
      );
    });
  }

  // The bytes of the media `keys` name, for a request.
  readMedia(keys: readonly string[]): Promise<Map<string, string>> {
    return this.db.run(async (db) => {
      const found = new Map<string, string>();
      for (const key of keys) {
        const row = await db.getFirstAsync<Row<"media", "data">>(
          "SELECT data FROM media WHERE id = ?",
          Number(key),
        );
        if (row === null)
          throw new Error("A photo or recording is no longer saved.");
        found.set(key, row.data);
      }
      return found;
    });
  }

  // A photo whole, of a draft or a message, by key.
  readPhoto(reference: PhotoReference): Promise<PhotoInput> {
    return this.db.run(async (db) => {
      const photo = await db.getFirstAsync<Row<"media", "data" | "thumbnail">>(
        "SELECT data, thumbnail FROM media WHERE id = ?",
        Number(reference.key),
      );
      if (photo === null || photo.thumbnail === null || photo.thumbnail === "")
        throw new Error("This photo is no longer available.");
      return {
        data: photo.data,
        thumbnail: photo.thumbnail,
        width: reference.width,
        height: reference.height,
      };
    });
  }

  // Internal readers take the connection they run on; public wrappers queue.
  private async readPhotoDraftFrom(db: Reader, chatId: string) {
    const rows = await db.getAllAsync<PhotoRow>(
      `SELECT d.media_id, m.thumbnail, d.width, d.height, d.encoded_length
        FROM draft_photos d JOIN media m ON m.id = d.media_id
        WHERE d.chat_key = ? ORDER BY d.media_id`,
      chatId,
    );
    return rows.map(toAttachment);
  }
  private async readRecordingDraftFrom(db: Reader, chatId: string) {
    const row = await db.getFirstAsync<RecordingRow>(
      `SELECT ${RECORDING_COLUMNS} FROM draft_recordings WHERE chat_key = ?`,
      chatId,
    );
    return row === null ? null : toRecording(row);
  }
  private async readDraftFrom(db: Reader, chatId: string) {
    const row = await db.getFirstAsync<Row<"drafts", "text">>(
      "SELECT text FROM drafts WHERE chat_key = ?",
      chatId,
    );
    return row?.text ?? "";
  }

  // Saves photos in `media` as the draft's, for a message sending them;
  // they stay the draft's until the message's write takes them (see
  // `writeLog`).
  addPhotoDraft(chatId: string, photos: PhotoInput[]) {
    return this.transaction(async (tx) => {
      await this.requireChat(tx, chatId);
      const existing = await tx.getFirstAsync<{ count: number; size: number }>(
        "SELECT COUNT(*) AS count, COALESCE(SUM(encoded_length), 0) AS size FROM draft_photos WHERE chat_key = ?",
        chatId,
      );
      if (
        (existing?.count ?? 0) + photos.length > MAX_PHOTOS ||
        (existing?.size ?? 0) +
          photos.reduce((sum, photo) => sum + photo.data.length, 0) >
          encodedLength(MAX_PHOTO_BYTES)
      )
        throw new Error(
          `Choose up to ${MAX_PHOTOS} photos under ${megabytes(MAX_PHOTO_BYTES)} combined.`,
        );
      for (const photo of photos) {
        const media = await tx.runAsync(
          "INSERT INTO media (chat_id, data, thumbnail) VALUES (?, ?, ?)",
          chatId,
          photo.data,
          photo.thumbnail,
        );
        await tx.runAsync(
          "INSERT INTO draft_photos (chat_key, media_id, width, height, encoded_length) VALUES (?, ?, ?, ?, ?)",
          chatId,
          media.lastInsertRowId,
          photo.width,
          photo.height,
          photo.data.length,
        );
      }
      return this.readPhotoDraftFrom(tx, chatId);
    });
  }
  // Removes a photo from the draft, and its bytes.
  removePhotoDraft(chatId: string, key: string) {
    return this.transaction(async (tx) => {
      const removed = await tx.runAsync(
        "DELETE FROM draft_photos WHERE chat_key = ? AND media_id = ?",
        chatId,
        Number(key),
      );
      if (removed.changes === 1)
        await tx.runAsync("DELETE FROM media WHERE id = ?", Number(key));
      return this.readPhotoDraftFrom(tx, chatId);
    });
  }

  readDraft(chatId: string): Promise<string> {
    return this.db.run((db) => this.readDraftFrom(db, chatId));
  }

  saveDraft(chatId: string, text: string): Promise<void> {
    return this.transaction(async (tx) => {
      if (!text) {
        await tx.runAsync("DELETE FROM drafts WHERE chat_key = ?", chatId);
        return;
      }
      // A delayed write must never resurrect a draft for a deleted conversation.
      await tx.runAsync(
        `INSERT INTO drafts (chat_key, text)
        SELECT ?, ? WHERE EXISTS (SELECT 1 FROM chats WHERE id = ?)
        ON CONFLICT(chat_key) DO UPDATE SET text = excluded.text`,
        chatId,
        text,
        chatId,
      );
    });
  }

  // Opens a conversation with its retained draft, in one read.
  activate(id: string): Promise<Workspace> {
    return this.transaction((tx) => this.readWorkspace(tx, id));
  }

  // Opens the new chat, making one when the last became a saved chat.
  activateNew(): Promise<Workspace> {
    return this.transaction(async (tx) =>
      this.readWorkspace(tx, await this.newChatId(tx)),
    );
  }

  private async readWorkspace(db: Reader, id: string): Promise<Workspace> {
    return {
      ...(await this.readList(db)),
      chat: await this.readConversation(db, id),
      draft: await this.readDraftContents(db, id),
    };
  }

  private async readDraftContents(
    db: Reader,
    id: string,
  ): Promise<DraftContents> {
    return {
      text: await this.readDraftFrom(db, id),
      photos: await this.readPhotoDraftFrom(db, id),
      recording: await this.readRecordingDraftFrom(db, id),
    };
  }

  setSelectedModel(chatId: string, model: string): Promise<void> {
    return this.transaction(async (tx) => {
      const result = await tx.runAsync(
        "UPDATE chats SET selected_model = ? WHERE id = ?",
        model,
        chatId,
      );
      if (result.changes !== 1) throw new MissingChatError();
    });
  }

  setReasoningLevel(chatId: string, level: string): Promise<void> {
    return this.transaction(async (tx) => {
      const result = await tx.runAsync(
        "UPDATE chats SET reasoning_level = ? WHERE id = ?",
        level,
        chatId,
      );
      if (result.changes !== 1) throw new MissingChatError();
    });
  }

  // Deletion commits together with the new chat's workspace, which replaces
  // the deleted chat when it was the open one.
  remove(id: string): Promise<Workspace> {
    return this.transaction(async (tx) => {
      // Expo's exclusive transaction uses a separate connection, whose foreign
      // key pragma is independent. Delete dependent rows explicitly here.
      await tx.runAsync("DELETE FROM drafts WHERE chat_key = ?", id);
      await tx.runAsync("DELETE FROM draft_photos WHERE chat_key = ?", id);
      await tx.runAsync("DELETE FROM draft_recordings WHERE chat_key = ?", id);
      await tx.runAsync("DELETE FROM entries WHERE chat_id = ?", id);
      await tx.runAsync("DELETE FROM media WHERE chat_id = ?", id);
      await tx.runAsync("DELETE FROM chats WHERE id = ?", id);
      return this.readWorkspace(tx, await this.newChatId(tx));
    });
  }
}
