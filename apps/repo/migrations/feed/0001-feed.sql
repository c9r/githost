-- The feed aspect: the Tenant's repositories' events, as ingest writes them (feed/event). Reads
-- come with the feed's own piece.
CREATE TABLE feed_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  actor_id INTEGER,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  involved TEXT NOT NULL
);
CREATE INDEX feed_events_repo ON feed_events (repo_id, seq);
CREATE INDEX feed_events_actor ON feed_events (actor_id, seq);
