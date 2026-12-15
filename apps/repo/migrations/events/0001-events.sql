-- The repository's events, in order: the outbox the ordered stream to the payer's Tenant reads,
-- and the source of webhook deliveries. Appended in the transaction of the write it records.
CREATE TABLE repo_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  mentions TEXT,
  at INTEGER NOT NULL
);

-- How far the Tenant has acked the stream: retention never prunes past it.
CREATE TABLE repo_event_cursor (
  stream TEXT PRIMARY KEY,
  acked INTEGER NOT NULL
);
