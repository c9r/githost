-- The mirror's seed cursors (src/mirror.ts, Mirror.remirror()): a table re-sent whole is paged by
-- the alarm by keyset, ≤ MIRROR_KEYS keys at a time, never in one statement. `after` is the last
-- key queued (JSON, null before the first page); the row goes when the table is done. A migration
-- that must re-send a whole table inserts its row here. Aspect "mirror", version 4.
CREATE TABLE IF NOT EXISTS mirror_seed (tbl TEXT PRIMARY KEY, after TEXT);
