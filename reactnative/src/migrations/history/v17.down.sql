-- Undo of the pending version 17, for development only: takes a database at
-- version 17 back to version 16, for a dev database stranded by a rewrite
-- of the pending step. The app never loads it. Run it with `sqlite3 -bail`.
--
-- It drops a chat's last entry when that is a failed reply with empty text,
-- ending `closed`, directly after a message: what version 17 gives a chat
-- ending on a message, and what the app saves while a reply is written.
-- Version 16 reads the chat ending on the message as failed, as before.
-- Lost: a chat whose reply was discarded also ends on its message, and so
-- reads at version 16 as failed, and upgrades with the failed reply back.
--
-- It drops the drafts' recordings. Lost: a recording given back to a draft,
-- or kept by a draft; version 16 deletes the media row of one saved at its
-- next start, and the file of one not saved yet stays in the cache.
--
-- It moves the drafts' photos out of `media` back into `draft_photos`, in
-- the order they were attached. Lost: their ids, renumbered from 1.

BEGIN IMMEDIATE;
DROP TABLE draft_recordings;
CREATE TABLE draft_photo_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_key TEXT NOT NULL,
  data TEXT NOT NULL,
  thumbnail TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  encoded_length INTEGER NOT NULL
);
INSERT INTO draft_photo_rows
  (chat_key, data, thumbnail, width, height, encoded_length)
SELECT d.chat_key, m.data, m.thumbnail, d.width, d.height, d.encoded_length
FROM draft_photos d JOIN media m ON m.id = d.media_id ORDER BY d.media_id;
DELETE FROM media WHERE id IN (SELECT media_id FROM draft_photos);
DROP TABLE draft_photos;
ALTER TABLE draft_photo_rows RENAME TO draft_photos;
CREATE INDEX draft_photos_by_chat ON draft_photos(chat_key, id);
DELETE FROM entries
WHERE json_extract(body, '$.kind') = 'reply'
  AND json_extract(body, '$.status') = 'failed'
  AND json_extract(body, '$.ending') = 'closed'
  AND json_extract(body, '$.text') = ''
  AND position = (SELECT MAX(position) FROM entries later
    WHERE later.chat_id = entries.chat_id)
  AND json_extract((SELECT body FROM entries prior
    WHERE prior.chat_id = entries.chat_id
      AND prior.position = entries.position - 1), '$.kind') = 'user';
PRAGMA user_version = 16;
COMMIT;
