-- RunnerQueue aspect "runner-queue" v1 (src/runners/runner-queue.ts): one runner, its jobs, and its
-- view of the sessions on it.
CREATE TABLE IF NOT EXISTS runner (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  id TEXT NOT NULL,
  owner TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  owner_type TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  capacity INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  seen_at INTEGER,
  disk_free INTEGER
);
CREATE TABLE IF NOT EXISTS jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  agent TEXT NOT NULL,
  session TEXT NOT NULL,
  spec TEXT NOT NULL,
  state TEXT NOT NULL,
  lease_until INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  done_at INTEGER,
  result TEXT
);
CREATE INDEX IF NOT EXISTS jobs_open ON jobs (seq) WHERE state != 'done';
CREATE INDEX IF NOT EXISTS jobs_open_agent ON jobs (agent, seq) WHERE state != 'done';
CREATE INDEX IF NOT EXISTS jobs_done ON jobs (done_at) WHERE state = 'done';
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  state TEXT NOT NULL,
  native_id TEXT,
  since INTEGER NOT NULL,
  why TEXT
);
CREATE INDEX IF NOT EXISTS sessions_live ON sessions (state) WHERE state != 'ended';
CREATE INDEX IF NOT EXISTS sessions_ended ON sessions (since) WHERE state = 'ended';
CREATE TABLE IF NOT EXISTS folders (
  agent TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  at INTEGER NOT NULL
);
