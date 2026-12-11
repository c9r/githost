-- The merge queue (src/pulls/queue.ts): one row per pull request in a base's queue, in `seq`
-- order. An entry that leaves is deleted; its history is the pull request's timeline.
CREATE TABLE queue_entries (
  pull INTEGER PRIMARY KEY,
  base TEXT NOT NULL,
  seq INTEGER NOT NULL,
  head TEXT NOT NULL,
  state TEXT NOT NULL,
  enqueuer TEXT NOT NULL,
  enqueuer_kind TEXT NOT NULL,
  enqueuer_id INTEGER,
  admin INTEGER NOT NULL DEFAULT 0,
  jump INTEGER NOT NULL DEFAULT 0,
  enqueued_at INTEGER NOT NULL,
  gen INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  group_base TEXT,
  group_head TEXT,
  group_ref TEXT,
  group_commit TEXT,
  checks_at INTEGER,
  step_at INTEGER
);
CREATE INDEX queue_entries_base ON queue_entries(base, seq);
CREATE INDEX queue_entries_group ON queue_entries(group_head);
