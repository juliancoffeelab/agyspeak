-- Undo of the pending version 18, for development only: takes a database at
-- version 18 back to version 17, for a dev database stranded by a rewrite
-- of the pending step. The app never loads it. Run it with `sqlite3 -bail`.
--
-- It drops the chats' reasoning levels and the replies' thinking. Lost: the
-- level chosen for each chat, and what each reply part's reasoning showed;
-- version 18's step gives every chat none, its replies the model's lowest
-- level, and every reply part no thinking.

BEGIN IMMEDIATE;
UPDATE entries SET body = json_remove(body, '$.thinking')
  WHERE json_extract(body, '$.kind') = 'reply';
ALTER TABLE chats DROP COLUMN reasoning_level;
PRAGMA user_version = 17;
COMMIT;
