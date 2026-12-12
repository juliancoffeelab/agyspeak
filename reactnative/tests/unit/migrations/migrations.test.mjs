import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { logIssue } from "../../../src/features/chat/runtime/log.ts";
import * as v16 from "../../../src/migrations/history/v16.ts";
import { testExports as migrationTests } from "../../../src/migrations/index.ts";
import {
  backups,
  connect,
  draftRecording,
  readHistory,
} from "../../helpers/sqlite.mjs";

const { historyRows } = migrationTests;

// A database at version 15, frozen as the supported baseline.
const baseline = readFileSync(new URL("./v15.sql", import.meta.url), "utf8");
const seeded = (setup) => {
  const connection = connect();
  connection.sqlite.exec(setup);
  return connection;
};

const version = (sqlite) =>
  sqlite.prepare("PRAGMA user_version").get().user_version;
const tables = (sqlite) =>
  sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);
const cells = (sqlite) =>
  Object.fromEntries(
    tables(sqlite).map((name) => [
      name,
      sqlite
        .prepare(`SELECT * FROM "${name}" ORDER BY rowid`)
        .all()
        .map((row) => ({ ...row })),
    ]),
  );
const schema = (sqlite) =>
  JSON.stringify(
    sqlite
      .prepare(
        "SELECT m.name AS tbl, p.* FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' ORDER BY m.name, p.cid",
      )
      .all()
      .concat(
        sqlite
          .prepare(
            "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name",
          )
          .all(),
      ),
  );

// Version 17's move of the drafts' photos: each is saved in `media`, after
// every row there, its thumbnail with it, and the draft lists it by key.
function draftPhotosMoved(draftPhotos, media) {
  const last = Math.max(0, ...media.map(({ id }) => id));
  return {
    draft_photos: draftPhotos.map((photo) => ({
      chat_key: photo.chat_key,
      media_id: last + photo.id,
      width: photo.width,
      height: photo.height,
      encoded_length: photo.encoded_length,
    })),
    media: [
      ...media,
      ...draftPhotos.map((photo) => ({
        id: last + photo.id,
        chat_id: photo.chat_key,
        data: photo.data,
        thumbnail: photo.thumbnail,
      })),
    ],
  };
}

// Every table has a row type, and every stored row matches it exactly.
function assertRowTypes(sqlite) {
  assert.deepEqual(tables(sqlite), Object.keys(historyRows).sort());
  for (const [table, rows] of Object.entries(cells(sqlite)))
    for (const row of rows)
      assert.deepEqual(historyRows[table].strict().parse(row), row, table);
}

// The baseline's tables after version 16's declared change, and version
// 17's, which changes none of its chats: the messages and photos tables
// become a log of entries and the media they name. A failed reply with a
// message after it is dropped; the reply the app closed before finishing
// ends its chat, and is kept as failed. Version 17 moves the draft's photo
// into `media`.
function upgradedCells(before) {
  const kept = { ...before };
  delete kept.messages;
  delete kept.photos;
  const reply = {
    kind: "reply",
    ending: null,
    providerMessage: null,
    usage: null,
    maxTokens: null,
    compaction: null,
    postedAt: null,
  };
  const entries = [
    [
      "chat-a",
      {
        kind: "user",
        text: "Hello\nthere",
        postedAt: null,
        audio: {
          key: "2",
          format: "wav",
          encodedLength: 16,
          durationMillis: 1200,
          levels: null,
        },
        photos: [{ key: "1", width: 640, height: 480, encodedLength: 20 }],
      },
    ],
    [
      "chat-a",
      {
        ...reply,
        status: "complete",
        text: "Hi! ünïcode",
        model: "vendor/model-a",
        elapsedMillis: 2300,
      },
    ],
    [
      "chat-b",
      {
        kind: "user",
        text: "Second question",
        audio: null,
        photos: [],
        postedAt: null,
      },
    ],
    [
      "chat-b",
      {
        kind: "user",
        text: "Interrupted",
        audio: null,
        photos: [],
        postedAt: null,
      },
    ],
    [
      "chat-b",
      {
        ...reply,
        status: "failed",
        text: "partial",
        model: "vendor/model-b",
        elapsedMillis: null,
        ending: "closed",
      },
    ],
  ];
  return {
    ...kept,
    entries: entries.map(([chat_id, body], index) => ({
      chat_id,
      position: index - entries.findIndex(([chat]) => chat === chat_id),
      body,
    })),
    ...draftPhotosMoved(before.draft_photos, [
      {
        id: 1,
        chat_id: "chat-a",
        data: "/9j/4AAQSkZJRgABAQ==",
        thumbnail: "/9j/thumb",
      },
      { id: 2, chat_id: "chat-a", data: "UklGRiQAAABXQVZF", thumbnail: null },
    ]),
    // Version 17: no draft holds a recording yet.
    draft_recordings: [],
  };
}

test("an empty database is created at the current version, with the upgraded baseline's schema", async () => {
  const { store, sqlite } = connect();
  await store.initialize({ systemLanguage: "uk" });
  assert.equal(version(sqlite), 17);
  // No chat is made until one is opened.
  assert.deepEqual(cells(sqlite).chats, []);
  const upgraded = seeded(baseline);
  await upgraded.store.initialize();
  assert.equal(schema(sqlite), schema(upgraded.sqlite));
  assert.deepEqual((await readHistory(store)).log, []);
  // A fresh installation reads aloud in the system language.
  assert.deepEqual(cells(sqlite).preferences, [
    { id: 1, default_model: "openrouter/free", speech_language: "uk" },
  ]);
  assertRowTypes(sqlite);
});

test("the baseline database upgrades with only the declared change, after a copy of it is written", async () => {
  const { store, sqlite } = seeded(baseline);
  const before = cells(sqlite);
  const copies = readdirSync(backups);
  await store.initialize();
  assert.equal(version(sqlite), 17);
  const after = cells(sqlite);
  after.entries = after.entries.map((row) => ({
    ...row,
    body: JSON.parse(row.body),
  }));
  assert.deepEqual(after, upgradedCells(before));
  assertRowTypes(sqlite);
  // The copy is the database as it was before the upgrade.
  const written = readdirSync(backups).filter((name) => !copies.includes(name));
  assert.equal(written.length, 1);
  const copy = connect(join(backups, written[0])).sqlite;
  assert.equal(version(copy), 15);
  assert.deepEqual(cells(copy), before);
  // Startup opens the chat nothing was sent in, with its model and draft.
  const stored = cells(sqlite);
  assert.deepEqual(await store.readNewChat(), {
    id: "d040f704c42df3fe7154f42b3a647daf",
    selectedModel: "draft/model",
    draft: { text: "  new chat draft\n", photos: [], recording: null },
  });
  assert.deepEqual(cells(sqlite), stored, "opening it creates nothing");
  // A saved chat's draft keeps its photo, by its key in `media`.
  assert.deepEqual((await store.activate("chat-a")).draft.photos, [
    {
      key: "3",
      thumbnail: "/9j/dthumb",
      width: 100,
      height: 200,
      encodedLength: 14,
    },
  ]);
  assert.deepEqual(
    await store.readPhoto({ key: "3", width: 100, height: 200 }),
    {
      data: "/9j/draftphoto",
      thumbnail: "/9j/dthumb",
      width: 100,
      height: 200,
    },
  );
});

test("the current version opens unchanged, without a copy", async () => {
  const { store, sqlite } = seeded(baseline);
  await store.initialize();
  const before = cells(sqlite);
  const copies = readdirSync(backups);
  await store.initialize();
  assert.equal(version(sqlite), 17);
  assert.deepEqual(cells(sqlite), before);
  assert.deepEqual(readdirSync(backups), copies);
});

test("other versions, unversioned tables and failed upgrades are rejected unchanged", async () => {
  for (const [setup, error] of [
    [baseline.replace(/user_version = 15/, "user_version = 14"), /version 14/],
    [baseline.replace(/user_version = 15/, "user_version = 18"), /version 18/],
    [baseline.replace(/PRAGMA user_version = 15;/, ""), /no version/],
    // A failing statement rolls back the statements before it.
    [`${baseline}\nCREATE TABLE media (id INTEGER);`, /already exists/],
    // The integrity gate rejects a dangling reference foreign keys let through.
    [
      `PRAGMA foreign_keys = OFF;\n${baseline}\nINSERT INTO messages (chat_id, role, text) VALUES ('gone', 'user', 'orphan');`,
      /dangling references/,
    ],
    // A draft photo whose chat is gone has no chat for its media row.
    [
      `${baseline}\nINSERT INTO draft_photos (chat_key, data, thumbnail, width, height, encoded_length) VALUES ('gone', 'x', 'x', 1, 1, 1);`,
      /dangling references/,
    ],
  ]) {
    const { store, sqlite } = seeded(setup);
    const before = JSON.stringify([
      version(sqlite),
      schema(sqlite),
      cells(sqlite),
    ]);
    await assert.rejects(store.initialize(), error);
    assert.equal(
      JSON.stringify([version(sqlite), schema(sqlite), cells(sqlite)]),
      before,
    );
  }
});

// The baseline at version 16, as its step left it.
const atVersion16 = () => {
  const connection = seeded(baseline);
  for (const { sql, params } of v16.upgrade)
    connection.sqlite.prepare(sql).run(...params);
  connection.sqlite.exec("PRAGMA user_version = 16");
  return connection;
};
const insertRow = (sqlite, sql, ...values) =>
  sqlite.prepare(sql).run(...values);
// Chats with the logs given, by id, written as rows of `entries`.
const writeLogs = (sqlite, logs) => {
  for (const [chat, log] of Object.entries(logs)) {
    insertRow(
      sqlite,
      "INSERT INTO chats (id, title, updated_at) VALUES (?, 't', 0)",
      chat,
    );
    log.forEach((entry, position) =>
      insertRow(
        sqlite,
        "INSERT INTO entries (chat_id, position, body) VALUES (?, ?, ?)",
        chat,
        position,
        JSON.stringify(entry),
      ),
    );
  }
};
const logOf = (sqlite, chat) =>
  sqlite
    .prepare("SELECT body FROM entries WHERE chat_id = ? ORDER BY position")
    .all(chat)
    .map(({ body }) => JSON.parse(body));

const user = (text) => ({
  kind: "user",
  text,
  audio: null,
  photos: [],
  postedAt: 1,
});
const reply = (status, text, ending) => ({
  kind: "reply",
  status,
  text,
  ending,
  providerMessage: null,
  model: "vendor/model-a",
  usage: null,
  maxTokens: 100,
  compaction: null,
  postedAt: 2,
  elapsedMillis: 1000,
});
// The reply the app saves while one is written, and version 17 gives a
// chat ending on a message.
const INTERRUPTED = {
  kind: "reply",
  status: "failed",
  text: "",
  ending: "closed",
  providerMessage: null,
  model: null,
  usage: null,
  maxTokens: null,
  compaction: null,
  postedAt: null,
  elapsedMillis: null,
};
const compaction = (instruction) => ({
  kind: "compaction",
  summary: { text: "Summary", tokens: 3, model: "vendor/model-a" },
  kept: [[{ entry: 0, from: 0, to: 1 }]],
  pass: "final",
  instruction,
});

// Version 16's logs, each of a shape its app wrote or its step made.
const V16_LOGS = {
  asked: [user("Q")],
  "asked twice": [user("Q"), user("Again")],
  answered: [user("Q"), reply("complete", "A", null)],
  "answered, then asked": [user("Q"), reply("complete", "A", null), user("Q")],
  closed: [user("Q"), reply("failed", "partial", "closed")],
  continuing: [user("Q"), reply("cut", "First, ", null), compaction("Go on.")],
  compacted: [user("Q"), reply("complete", "A", null), compaction(null)],
  empty: [],
};

test("version 16's chats ending on a message upgrade with their reply failed as the app closed on it", async () => {
  const { store, sqlite } = atVersion16();
  writeLogs(sqlite, V16_LOGS);
  const before = cells(sqlite);
  await store.initialize();
  assert.equal(version(sqlite), 17);
  const expected = Object.fromEntries(
    Object.entries(V16_LOGS).map(([chat, log]) => [
      chat,
      log.at(-1)?.kind === "user" ? [...log, INTERRUPTED] : log,
    ]),
  );
  for (const [chat, log] of Object.entries(expected)) {
    assert.deepEqual(logOf(sqlite, chat), log, chat);
    assert.equal(logIssue(log), null, chat);
  }
  // Nothing else changes: the baseline's chats, and every other table.
  const after = cells(sqlite);
  const added = after.entries.filter(
    (row) =>
      !before.entries.some(
        (old) => old.chat_id === row.chat_id && old.position === row.position,
      ),
  );
  assert.deepEqual(
    added.map(({ chat_id, position }) => [chat_id, position]),
    [
      ["asked", 1],
      ["asked twice", 2],
      ["answered, then asked", 3],
    ],
  );
  assert.deepEqual(
    { ...after, entries: after.entries.filter((row) => !added.includes(row)) },
    {
      ...before,
      ...draftPhotosMoved(before.draft_photos, before.media),
      draft_recordings: [],
    },
  );
  assertRowTypes(sqlite);
});

// The pending version's undo, for development: it takes a version-17
// database back to version 16, with the losses it declares.
const undo = readFileSync(
  new URL("../../../src/migrations/history/v17.down.sql", import.meta.url),
  "utf8",
);

test("the undo takes the upgraded baseline and version 16's logs back to version 16", async () => {
  const fixture = atVersion16();
  writeLogs(fixture.sqlite, V16_LOGS);
  const { store, sqlite } = atVersion16();
  writeLogs(sqlite, V16_LOGS);
  await store.initialize();
  const { key } = await draftRecording(store, "empty", "UklGRg==", {
    format: "wav",
    durationMillis: 1200,
    levels: [0.5, 1],
  });
  // A recording kept by its file, its bytes not saved yet.
  await store.keepRecording("asked", {
    file: "file:///cache/recording.m4a",
    format: "m4a",
    durationMillis: 900,
    levels: null,
  });
  const photo = { data: "/9j/later", thumbnail: "/9j/t", width: 3, height: 4 };
  await store.addPhotoDraft("empty", [photo]);
  assertRowTypes(sqlite);
  sqlite.exec(undo);
  assert.equal(version(sqlite), 16);
  assert.equal(schema(sqlite), schema(fixture.sqlite));
  assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
  // The declared loss: the drafts' recordings, the bytes of one saved left
  // for version 16 to delete at its next start, and the file of one not
  // saved left in the cache. The drafts' photos are back in
  // `draft_photos`, in the order they were attached, numbered from 1.
  const expected = cells(fixture.sqlite);
  assert.deepEqual(cells(sqlite), {
    ...expected,
    draft_photos: [
      ...expected.draft_photos,
      {
        id: expected.draft_photos.length + 1,
        chat_key: "empty",
        ...photo,
        encoded_length: photo.data.length,
      },
    ],
    media: [
      ...expected.media,
      {
        id: Number(key),
        chat_id: "empty",
        data: "UklGRg==",
        thumbnail: null,
      },
    ],
  });
});

test("a log the app wrote goes back to version 16 and upgrades again, its discarded reply failed as the app closed on it", async () => {
  const { store, sqlite } = connect();
  await store.initialize();
  const logs = {
    // The app closed while a reply, a retry or a continuation was written.
    writing: [user("Q"), INTERRUPTED],
    retrying: [user("Q"), reply("complete", "A", null), user("Q"), INTERRUPTED],
    continuing: [
      user("Q"),
      reply("cut", "First, ", null),
      compaction("Go on."),
      INTERRUPTED,
    ],
    // A reply discarded, its message kept.
    discarded: [user("Q"), reply("complete", "A", null), user("Q")],
    stopped: [user("Q"), reply("stopped", "Part", "stopped")],
  };
  for (const [chat, log] of Object.entries(logs)) {
    assert.equal(logIssue(log), null, chat);
    await store.seedChat(chat);
    await store.writeLog(chat, 0, log, null, "vendor/model-a", 1);
  }
  sqlite.exec(undo);
  assert.equal(version(sqlite), 16);
  const undone = {
    ...logs,
    writing: logs.writing.slice(0, -1),
    retrying: logs.retrying.slice(0, -1),
  };
  for (const [chat, log] of Object.entries(undone))
    assert.deepEqual(logOf(sqlite, chat), log, chat);
  await store.initialize();
  assert.equal(version(sqlite), 17);
  // The declared loss: a discarded reply comes back as one the app closed
  // on, to be discarded again.
  const again = { ...logs, discarded: [...logs.discarded, INTERRUPTED] };
  for (const [chat, log] of Object.entries(again))
    assert.deepEqual(logOf(sqlite, chat), log, chat);
  assertRowTypes(sqlite);
});

// Every sentence the app saved as a reply's error before version 16, as
// git history holds them, a template's up to its first value; and what the
// undo writes.
const APP_SENTENCES = [
  "The app closed before this reply finished.",
  "The app closed before this reply finished. You can retry it.",
  "Stopped.",
  "Stopped. You can retry this reply.",
  "Reply cancelled.",
  "Reply stopped.",
  "Reply failed.",
  "Reached the length limit.",
  "Cut off at this conversation’s length limit.",
  "Cut off: the conversation couldn’t be compacted.",
  "Couldn’t compact this conversation. Retry the compaction to continue.",
  "Couldn’t make room for that message.",
  "The conversation couldn’t be compacted: compact it again or choose another model.",
  "One message in this conversation is too large for this model to summarize. A model with a larger context window can continue it.",
  "The summary reached its length limit.",
  "The summary timed out.",
  "The model wrote an empty summary.",
  "That message doesn’t fit in what’s left of this conversation.",
  "That message is too long for this model.",
  "That recording is too long for this model.",
  "That message is too long. Please keep it under ",
  "This model’s context window is too small for a conversation.",
  "Timed out.",
  "The request timed out.",
  "The request timed out. You can retry it.",
  "The model returned no text.",
  "The model returned no text. You can retry or choose another model.",
  "The model wrote nothing.",
  "The request failed.",
  "The request failed. You can retry it.",
  "Unknown failure.",
  "Couldn’t reach OpenRouter. Check your connection and retry.",
  "OpenRouter returned no response stream.",
  "OpenRouter returned an invalid response stream.",
  "OpenRouter returned an invalid response.",
  "The response stream ended early.",
  "The response stream ended early. You can retry it.",
  "OpenRouter is not connected.",
  "Connect OpenRouter in Settings first.",
  "Choose a model first.",
  "OpenRouter rejected the key. Check it in Settings.",
  "OpenRouter rejected this key.",
  "OpenRouter reports insufficient credits for this model.",
  "The request was rate limited. Try again later.",
  "The model provider is rate limited. Try again later.",
  "No provider is available for this model right now. Try again later.",
  "OpenRouter request failed (HTTP ",
  "OpenRouter answered with an error.",
  "Couldn’t verify ",
  "Audio must be nonempty and under ",
  "Choose an M4A, MP3, WAV, AAC, OGG, FLAC, AIFF, or WebM audio file.",
  "Choose a nonempty audio file under ",
  "Choose a supported audio file under ",
  "Choose a smaller photo (under ",
  "Choose between 1 and ",
  "Choose between one and four photos.",
  "Choose up to ",
  "Keep photos under ",
  "Couldn’t read that photo. Choose it again.",
  "Couldn’t read audio. Please try again.",
  "Invalid audio.",
  "Invalid photos.",
  "Unsupported input.",
  "A photo is missing from this conversation.",
  "A recording is missing from this conversation.",
  "A photo or recording is no longer saved.",
  "Media ",
  "The tokenizer couldn’t be loaded.",
  "The tokenizer isn't loaded.",
  "Gemini returned an invalid voice reply. You can retry it.",
  "No speech or reply was recognized. Try a clearer recording.",
  "Cannot reach your Mac. Check its address, the companion server, and your Wi-Fi or VPN connection.",
  "The Mac did not respond in time. Check that it is awake and reachable. Your message may still be processing.",
  "The Mac returned HTTP ",
  "This address did not return an AGSpeak response. Check your Mac address.",
  "This server version is not compatible with the app.",
];

// Each way version 15 saved how a reply ended: its status, text and error;
// and the part the upgrade makes of it, as its status, ending and provider
// message. The last rows are a real phone's.
const HTTP_400 = "OpenRouter request failed (HTTP 400).";
const DESERIALIZE =
  "Provider returned error Failed to deserialize the JSON body into the target type";
const REASONING =
  "Reasoning is mandatory for this endpoint and cannot be disabled.";
const ENDED = [
  [
    ["cancelled", "part", "Stopped."],
    ["stopped", "stopped", null],
  ],
  [
    ["cancelled", "part", null],
    ["stopped", "stopped", null],
  ],
  [
    ["cancelled", "part", "Reached the length limit."],
    ["stopped", "length", null],
  ],
  [
    ["cancelled", "part", "Cut off at this conversation’s length limit."],
    ["stopped", "cut-off", null],
  ],
  [
    ["cancelled", "part", "Timed out."],
    ["stopped", "timeout", null],
  ],
  [
    ["cancelled", "", "Timed out."],
    ["failed", "timeout", null],
  ],
  [
    ["cancelled", "part", "Cut off: the conversation couldn’t be compacted."],
    ["stopped", "no-compaction", null],
  ],
  [
    ["cancelled", "part", "Something an older version said."],
    ["stopped", "stopped", null],
  ],
  [
    ["cancelled", "part", "OpenRouter rejected the key. Check it in Settings."],
    ["stopped", "stopped", null],
  ],
  [
    ["complete", "", null],
    ["failed", "empty", null],
  ],
  [
    ["failed", "", "The model returned no text."],
    ["failed", "empty", null],
  ],
  [
    ["pending", "partial", null],
    ["failed", "closed", null],
  ],
  [
    [
      "failed",
      "",
      "The app closed before this reply finished. You can retry it.",
    ],
    ["failed", "closed", null],
  ],
  [
    ["failed", "", null],
    ["failed", "request-failed", null],
  ],
  [
    [
      "failed",
      "",
      "Couldn’t reach OpenRouter. Check your connection and retry.",
    ],
    ["failed", "request-failed", null],
  ],
  [
    ["failed", "", "Choose between 1 and 5 photos."],
    ["failed", "request-failed", null],
  ],
  [
    ["failed", "some", "Rate limited"],
    ["failed", "request-failed", null],
  ],
  [
    [
      "failed",
      "",
      "Model A doesn’t support audio input. Choose an audio-capable model in Settings.",
    ],
    ["failed", "unsupported-input", null],
  ],
  [
    [
      "failed",
      "",
      "That message doesn’t fit in what’s left of this conversation.",
    ],
    ["failed", "no-room", null],
  ],
  [
    [
      "failed",
      "",
      "This model’s context window is too small for a conversation.",
    ],
    ["failed", "too-small", null],
  ],
  [
    ["failed", "", "Couldn’t make room for that message."],
    ["failed", "not-compacted", null],
  ],
  [
    ["failed", "", "The request was rate limited. Try again later. Slow down"],
    ["failed", "provider-error", "Slow down"],
  ],
  [
    [
      "failed",
      "",
      "The model provider is rate limited. Try again later. Upstream busy",
    ],
    ["failed", "provider-error", "Upstream busy"],
  ],
  [
    ["failed", "", "OpenRouter request failed (HTTP 500)."],
    ["failed", "provider-error", null],
  ],
  [
    ["cancelled", "", "Stopped. You can retry this reply."],
    ["failed", "stopped", null],
  ],
  [
    [
      "cancelled",
      "",
      "Couldn’t compact this conversation. Retry the compaction to continue.",
    ],
    ["failed", "no-compaction", null],
  ],
  [
    ["failed", "", `${HTTP_400} ${DESERIALIZE}`],
    ["failed", "provider-error", DESERIALIZE],
  ],
  [
    ["failed", "", `${HTTP_400} ${REASONING}`],
    ["failed", "provider-error", REASONING],
  ],
];

test("the app's old sentences become endings", async () => {
  const { store, sqlite } = seeded(baseline);
  const insert = (sql, ...values) => sqlite.prepare(sql).run(...values);
  ENDED.forEach(([[status, text, error]], index) => {
    const chat = `ended-${index}`;
    insert(
      "INSERT INTO chats (id, title, updated_at) VALUES (?, 't', 0)",
      chat,
    );
    const asked = insert(
      "INSERT INTO messages (chat_id, role, text) VALUES (?, 'user', 'Q')",
      chat,
    ).lastInsertRowid;
    insert(
      "INSERT INTO messages (chat_id, role, text, status, reply_to, error) VALUES (?, 'assistant', ?, ?, ?, ?)",
      chat,
      text,
      status,
      asked,
      error,
    );
  });
  const replies = () =>
    ENDED.map((_, index) => {
      const { body } = sqlite
        .prepare(
          "SELECT body FROM entries WHERE chat_id = ? ORDER BY position DESC LIMIT 1",
        )
        .get(`ended-${index}`);
      return JSON.parse(body);
    });
  // Every chat's log is one this version writes, and no reply in it, the
  // baseline's included, saves the app's words as the provider's.
  const assertSaved = () => {
    const chats = sqlite.prepare("SELECT id FROM chats").all();
    for (const { id } of chats) {
      const log = sqlite
        .prepare("SELECT body FROM entries WHERE chat_id = ? ORDER BY position")
        .all(id)
        .map(({ body }) => JSON.parse(body));
      assert.equal(logIssue(log), null, id);
      for (const entry of log)
        if (entry.kind === "reply" && entry.providerMessage !== null)
          for (const sentence of APP_SENTENCES)
            assert.ok(
              !entry.providerMessage.startsWith(sentence),
              entry.providerMessage,
            );
    }
  };
  await store.initialize();
  assert.deepEqual(
    replies().map((entry) => [
      entry.status,
      entry.ending,
      entry.providerMessage,
    ]),
    ENDED.map(([, upgraded]) => upgraded),
  );
  assertSaved();
  assertRowTypes(sqlite);
});
