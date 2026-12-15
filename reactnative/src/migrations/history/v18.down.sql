-- Undo of the pending version 18, for development only: takes a database at
-- version 18 back to version 17, for a dev database stranded by a rewrite
-- of the pending step. The app never loads it. Run it with `sqlite3 -bail`.
--
-- It drops the chats' reasoning levels. Lost: the level chosen for each
-- chat; version 18's step gives every chat none, and its replies the
-- model's lowest level.

BEGIN IMMEDIATE;
ALTER TABLE chats DROP COLUMN reasoning_level;
PRAGMA user_version = 17;
COMMIT;
