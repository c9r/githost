-- Notify at ingest (event-path.md, piece D): a repository's notifications go to each principal's
-- Inbox (`inbox:<accountId>@<epoch>`) on the same outbox as the Tenant's stream. SQLite can't widen
-- a CHECK in place, so the cursor table is rebuilt with its rows.
CREATE TABLE replication_cursor_next (
  dest TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('tenant', 'inbox')),
  target_id INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  acked INTEGER NOT NULL DEFAULT 0,
  -- The queued delivery's time: at most one is queued per destination.
  due_at INTEGER
);
INSERT INTO replication_cursor_next (dest, kind, target_id, epoch, last_seq, acked, due_at)
  SELECT dest, kind, target_id, epoch, last_seq, acked, due_at FROM replication_cursor;
DROP TABLE replication_cursor;
ALTER TABLE replication_cursor_next RENAME TO replication_cursor;
