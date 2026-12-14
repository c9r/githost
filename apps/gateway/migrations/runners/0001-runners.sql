-- Account aspect "runners" v1 (src/runners/runners-sql.ts): the runners an account (a person or
-- an org) registered, each with its credential's hash. Not in `tokens`: a runner credential
-- authenticates as no account, so verify() must never find it.
CREATE TABLE IF NOT EXISTS runners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  capacity INTEGER NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
