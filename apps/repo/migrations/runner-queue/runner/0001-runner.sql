-- RunnerQueue aspect "runner-queue" v1 (src/runner-queue/runner-queue-sql.ts): the one runner this
-- queue is, as its owner registered it, keyed by account ids.
CREATE TABLE IF NOT EXISTS runner (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  runner_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('User', 'Organization')),
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  capacity INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  seen_at INTEGER,
  disk_free INTEGER
);
