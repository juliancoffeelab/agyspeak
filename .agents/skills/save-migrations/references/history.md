# Chat history versions

One section per version of `chat-history.db`: what its step changed, kept and
dropped. Read a section when changing or investigating that version; add one
with each new step.

## Version 15: baseline

The oldest supported version. `reactnative/src/migrations/history/v15.ts` holds
its full schema and creates an empty database; anything older is rejected
unchanged.

A chat with no messages and an empty title is a new chat nothing was sent in
yet. Its draft text, draft photos and chosen model are stored under its id like
any other chat's. `drafts.chat_key` and `draft_photos.chat_key` are always chat
ids.

The steps from version 12 were removed on the branch that introduced this
baseline, after every installation had opened a version-15 build. They dropped
`app_state.active_chat_id` (13) and `app_state.last_sent_chat_id` (14), then
moved the unsent new chat's draft, photos and model from the empty key and
`app_state.draft_model` to a chat row and dropped `app_state` (15).

The frozen fixture, `reactnative/tests/unit/migrations/v15.sql`, was written by
those steps from the version-12 fixture. Its chat
`d040f704c42df3fe7154f42b3a647daf` is the new chat they created, holding a
draft and a chosen model.

## Version 16: chats as logs of entries

`reactnative/src/migrations/history/v16.ts` replaces `messages` and `photos`
with two tables, `entries` and `media`; `chats`, `drafts`, `draft_photos` and
`preferences` are unchanged.

- `entries`: a chat's log, one row per entry at `position` 0, 1, 2… of
  `chat_id` (referencing `chats`). `body` is the entry as JSON, of the shape
  `entry` in the module declares: a user message, one request's part of a
  reply, or a compaction (a summary, the ranges of earlier entries given word
  for word after it, and the instruction that continues a reply it cut).
  A part saves how it ended short of complete as one code, `ending`, and no
  sentence the app shows for it; `providerMessage` holds only the provider's
  own words on a `provider-error` part. Why a reply failed beyond that lives
  in memory, and a chat opened failed has no details.
  Replies and messages carry no ids; compactions and parts refer to entries by
  position, so entries are only appended or truncated, never moved.
- `media`: the bytes of a photo (with its `thumbnail`) or a recording (with a
  null one), by `id`, for `chat_id`. An entry names one by its `id` as text in
  its `key`. Media no entry names is garbage and is deleted at startup.

The step converts every version-15 message, in `id` order per chat:

- A user message becomes a user entry with its text, recording and photos.
  Photos keep their `id` as their key; a recording's key is its message `id`
  plus the highest photo `id`. `levels` and `durationMillis` come from
  `audio_metadata`, null when it held none. `postedAt` is null.
- A reply that says nothing (status `failed` or `pending`, or empty text) is
  dropped when any message follows it in its chat; its user message is kept,
  unanswered, so a version-16 log may hold a user entry followed by another.
  One that ends its chat becomes a `failed` part with its text.
- A `complete` reply becomes a `complete` part, and a `cancelled` one with
  text a `stopped` part.
- Versions 15 and before saved a sentence as a reply's error; the step
  reads it once into the part's `ending`, and nothing after it reads one.
  `v16.ts` lists every sentence the app saved, found in the repository's
  history, by its code. An empty `complete` reply ended `empty`, and a
  `pending` one `closed`. A `cancelled` reply with no error ended `stopped`,
  and a `failed` one `request-failed`. Sentences for stopping, the length
  limit, the conversation's cut-off, timing out, writing nothing, the app
  closing, no room, a context too small, and a model's missing photo or
  audio support map to `stopped`, `length`, `cut-off`, `timeout`, `empty`,
  `closed`, `no-room`, `too-small` and `unsupported-input`. A failed
  compaction's sentence maps to `no-compaction` on a `cancelled` reply and
  `not-compacted` on a `failed` one.
- A `cancelled` reply is never a provider's error. On a `failed` reply, an
  error that starts with the app's sentence for an HTTP status ("OpenRouter
  request failed (HTTP n).", the key, credits, rate-limit or no-provider
  sentences, or the undo's "OpenRouter answered with an error.") is
  `provider-error`. Its `providerMessage` is what
  follows that sentence after a space, or null when nothing does.
- Any other error is taken as the app's own wording and dropped, a
  declared loss: a `cancelled` reply's becomes `stopped`, a `failed` one's
  `request-failed`, and its text is kept nowhere.
- Replies keep `model` and `elapsed_millis`; `usage`, `maxTokens`,
  `compaction` and `postedAt` are null, since version 15 kept none of them.
- A photo whose message is missing fails the step rather than being dropped.

Version 15 held no summaries, so no compaction entries are made.

Undo: `reactnative/src/migrations/history/v16.down.sql` takes a version-16
database back to version 15, for development only, while the version is
pending. It is plain SQL run with `sqlite3 -bail`; the app never loads it.
`messages` and `photos` are recreated as version 15 creates them, messages
renumbered in their chats' order and photos in their messages', and the
status and ending map back to the status and sentence version 15 saved, as
the step above maps them forward. It is lossy:

- compaction entries are dropped, and their chats come back uncompacted with
  every message;
- a cut reply's parts are joined into one message, with the last part's
  status, error and model and the sum of the parts' elapsed times;
- a failed reply the step dropped stays dropped;
- an ending comes back as a sentence the step reads back to it, but for
  two: the reply's whole limit comes back as "Reached the length limit."
  (`length`), and a model's missing media support as "The request
  failed." (`request-failed`). A provider's error comes back as
  "OpenRouter answered with an error.", then the provider's message if
  there is one, which the step reads back as the same error;
- usage, `maxTokens`, `compaction` and `postedAt` are lost, since version 15
  has no columns for them.

A chat that had been compacted comes back uncompacted with its continued
replies as single messages, which at a small limit can be larger than a
compaction request, leaving that chat unable to compact.

Version 17 deleted it; `git show 9589ac5:reactnative/src/migrations/history/v16.down.sql`
holds it.

## Version 17: a reply being written saved as failed; a draft's recording and photos in `media`

`reactnative/src/migrations/history/v17.ts` changes no entry shape; `entry`
is version 16's. It adds one table, `draft_recordings`, empty after the
step: a chat's draft holds at most one recording, keyed by `chat_key`, with
the `format`, `duration_millis` and `levels` (a JSON array or NULL) its
message's `audio` will name. A recording is the draft's from the moment it
ends: the row names its `file` (a URI, unique) then, and `media_id` and
`encoded_length` are NULL. Its bytes are saved later in `media` row
`media_id` (unique), with their `encoded_length`, and `file` set NULL in
the same transaction; the app deletes the file only after that commits.
Exactly one of `file` and `media_id` is set, and `encoded_length` with
`media_id`, by CHECK constraints. A recording is sent only once its bytes
are saved; the write of the message naming it deletes the row in the same
transaction, so the recording is in the draft or in the log, never both and
never neither. A send given back leaves it in the draft. The startup sweep
keeps a `media` row a draft recording names; at startup the app saves the
bytes of every recording still in its file, and drops a row whose file is
gone.

It rewrites `draft_photos` as references, as `draft_recordings` is: a row
is a photo of chat `chat_key`'s draft, its bytes and thumbnail in `media`
row `media_id` (the primary key, so the draft lists its photos in the order
they were attached), with the `width`, `height` and `encoded_length` its
message's photo will name; the index `draft_photos_by_chat` is on
`(chat_key, media_id)`. The app saves a photo there when it is attached,
both rows in one transaction, and deletes both when it is removed by hand.
The write of a message deletes exactly the rows whose keys the message
names, in the same transaction. The startup sweep keeps a `media` row a
draft photo names. The step moves each existing draft photo into `media`,
keyed after every row there (the highest id plus the photo's old id), with
`chat_id` its `chat_key`: a draft photo whose chat is gone fails the
upgrade, through the dangling-reference check, rather than be dropped.

From this version the app saves, with a message it sends, a `failed` reply
with empty text, ending `closed` and every other field null, and replaces it
when the reply finishes, fails or is stopped. It saves the same after a cut
reply while the continuation is being written. A chat opened after the app
closed mid-reply therefore ends on that failed reply. A chat ending on a
message is one whose reply was discarded, and opens ready: discarding a
reply keeps its message.

Version 16 read a chat ending on a message as failed, its reply never
arrived. The step appends that failed reply to every chat whose last entry
is a user entry, at the next position, so it opens failed as before, with
Retry and Discard. Other chats are unchanged; the baseline fixture has none
ending on a message.

Undo: `reactnative/src/migrations/history/v17.down.sql` takes a version-17
database back to version 16, for development only, while the version is
pending. It drops a chat's last entry when it is such a failed reply
directly after a user entry. It is lossy: version 16 reads a chat whose
reply was discarded as failed, and the step gives it the failed reply back.
A failed reply version 16's step made, empty and ending `closed` after a
message, is dropped too; version 16 reads its chat the same way. It drops
`draft_recordings`, losing the recordings drafts hold; the `media` rows of
those saved stay until version 16's sweep deletes them at its next start,
and the files of those not saved yet stay in the cache. It moves the
drafts' photos back from `media` into `draft_photos` with their bytes, in
the order they were attached, their ids renumbered from 1, and deletes
their `media` rows.

`tests/unit/migrations/migrations.test.mjs` runs the step on version 16's
baseline with logs of each shape.

Version 18 deleted it; `git show 3da6546:reactnative/src/migrations/history/v17.down.sql`
holds it.

## Version 18: a chat's reasoning level, a reply's thinking

`reactnative/src/migrations/history/v18.ts` adds one column to `chats`:
`reasoning_level`, TEXT, NULL. It is the level the person chose for the
chat's replies, named as the model that offered it names it (an effort such
as `high` or `none`, or `on` for a model that reasons on or off), or NULL
when none was chosen. A reply asks for the chosen level where the chat's
model offers it, else for the model's lowest; nothing in the database ties
the level to a model.

A reply entry gains `thinking`: null, or `{kind, text, durationMillis}`,
what the model's readable reasoning showed while the part was written.
`kind` is `text` for the model's own reasoning text and `summary` for a
summary of it; `durationMillis` runs from its first fragment to the part's
first text, or to the part's end without one. It is for the person only:
never sent to a model or counted. A compaction's summary request saves none.

The step adds the column, NULL in every chat, and sets `thinking` to null in
every reply; no other table or row changes.

Undo: `reactnative/src/migrations/history/v18.down.sql` takes a version-18
database back to version 17, for development only, while the version is
pending. It removes every reply's `thinking`, losing it, and drops the
column, losing the level chosen for each chat; the step gives every chat
none and every reply no thinking again.

`tests/unit/migrations/migrations.test.mjs` runs the step on the baseline
and on version 16's logs, and the undo on the upgraded baseline with a
chosen level and a reply's thinking, then upgrades it again.
