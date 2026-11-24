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
-- It drops the drafts' recordings. Lost: a recording given back to a draft;
-- version 16 deletes its media row at its next start.

BEGIN IMMEDIATE;
DROP TABLE draft_recordings;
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
