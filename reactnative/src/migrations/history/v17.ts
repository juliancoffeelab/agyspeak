import { z } from "zod";

import * as v15 from "./v15.ts";
import * as v16 from "./v16.ts";

// Version 17: a reply being written is saved as one the app closed on
// before it finished, until the reply ends; a log ending on a message is one
// whose reply was discarded. A draft may hold a recording, by its file until
// its bytes are saved in `media`, and its photos are saved in `media` when
// attached. Entries are as they were.
export const version = 17;

const text = z.string();
const count = z.number().int().nonnegative();
const key = z.number().int().positive();

export const entry = v16.entry;
export const rows = {
  ...v16.rows,
  // A photo a chat's draft holds, saved as `media` row `media_id` (with its
  // thumbnail) when attached, for a message sending it, which takes it from
  // the draft once written. The draft lists its photos by `media_id`.
  draft_photos: z.object({
    chat_key: text,
    media_id: key,
    width: z.number().int(),
    height: z.number().int(),
    encoded_length: count,
  }),
  // The recording a chat's draft holds: in its `file` (a URI) from the
  // moment it ends, until its bytes are saved as `media` row `media_id`,
  // with their `encoded_length`, for a message sending it, which takes it
  // from the draft once written. Exactly one of `file` and `media_id` is
  // set. `levels` is the JSON array of its loudness bars, or null.
  draft_recordings: z.object({
    chat_key: text,
    file: text.nullable(),
    media_id: key.nullable(),
    format: text,
    encoded_length: count.nullable(),
    duration_millis: count.nullable(),
    levels: text.nullable(),
  }),
};
export type Rows = {
  [table in keyof typeof rows]: z.infer<(typeof rows)[table]>;
};

// Until now a reply was discarded with its message, so a chat ending on a
// message was one the app closed on before its reply arrived: it is given
// the reply that failed so, as the app now saves one.
const INTERRUPTED = `json_object(
  'kind', 'reply',
  'status', 'failed',
  'text', '',
  'ending', 'closed',
  'providerMessage', NULL,
  'model', NULL,
  'usage', NULL,
  'maxTokens', NULL,
  'compaction', NULL,
  'postedAt', NULL,
  'elapsedMillis', NULL)`;

// A draft photo's key: after every saved media row's, in the order it was
// attached.
const PHOTO_KEY = "(SELECT COALESCE(MAX(id), 0) FROM media) + id";

export const upgrade: v15.Statement[] = [
  ...[
    // A draft photo whose chat is gone has no chat for its media row: the
    // upgrade fails on it rather than drop it.
    "ALTER TABLE draft_photos ADD COLUMN media_id INTEGER",
    `UPDATE draft_photos SET media_id = ${PHOTO_KEY}`,
    `INSERT INTO media (id, chat_id, data, thumbnail)
    SELECT media_id, chat_key, data, thumbnail FROM draft_photos ORDER BY id`,
    `CREATE TABLE draft_photo_refs (
    chat_key TEXT NOT NULL,
    media_id INTEGER PRIMARY KEY NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    encoded_length INTEGER NOT NULL
  )`,
    `INSERT INTO draft_photo_refs
    SELECT chat_key, media_id, width, height, encoded_length
    FROM draft_photos ORDER BY id`,
    "DROP TABLE draft_photos",
    "ALTER TABLE draft_photo_refs RENAME TO draft_photos",
    "CREATE INDEX draft_photos_by_chat ON draft_photos(chat_key, media_id)",
  ].map((sql) => ({ sql, params: [] })),
  {
    sql: `CREATE TABLE draft_recordings (
    chat_key TEXT PRIMARY KEY NOT NULL,
    file TEXT UNIQUE,
    media_id INTEGER UNIQUE,
    format TEXT NOT NULL,
    encoded_length INTEGER,
    duration_millis INTEGER,
    levels TEXT CHECK (levels IS NULL OR json_valid(levels)),
    CHECK ((file IS NULL) = (media_id IS NOT NULL)),
    CHECK ((media_id IS NULL) = (encoded_length IS NULL))
  )`,
    params: [],
  },
  {
    sql: `INSERT INTO entries (chat_id, position, body)
    SELECT e.chat_id, e.position + 1, ${INTERRUPTED}
    FROM entries e
    WHERE json_extract(e.body, '$.kind') = 'user'
      AND e.position = (SELECT MAX(position) FROM entries
        WHERE chat_id = e.chat_id)`,
    params: [],
  },
];
