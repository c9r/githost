-- Events ingest couldn't apply (a contract bug between versions): acked past and never retried, so
-- they're kept here to be looked at, at most 4 KB of each, and pruned with the feed's window.
CREATE TABLE rejected (
  stream_kind TEXT NOT NULL,
  stream_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  PRIMARY KEY (stream_kind, stream_id, seq)
);
CREATE INDEX rejected_at ON rejected (at);
