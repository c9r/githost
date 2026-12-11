-- The mirror's prune cursor (src/mirror.ts, Mirror.remirror({ prune: true })): one row. After a DO
-- is recovered to an earlier moment, D1 still holds rows made after it; a prune pages D1's keys
-- table by table (`tbl`, an index into the writer's table list; `after`, the last key seen, JSON)
-- and queues the ones the DO no longer has. Aspect "mirror", version 3.
CREATE TABLE IF NOT EXISTS mirror_prune (id INTEGER PRIMARY KEY CHECK (id = 1), tbl INTEGER NOT NULL, after TEXT, pruning INTEGER NOT NULL, done_at INTEGER);
