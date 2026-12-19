-- Push protection's bypasses (GitHub's push-protection-bypasses): a placeholder for each githost token a refused
-- push held, made in the refusal's transaction, named in its unblock URL, and taken only by the pusher with a
-- reason. A taken one lets that token through that pusher's pushes here until expire_at (3 hours, as on GitHub).
-- Never the token: its hash (SHA-256 hex, as auth keeps it) and where the refusal found it.
CREATE TABLE push_bypasses (
  placeholder TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  pusher INTEGER NOT NULL,
  commit_oid TEXT,
  path TEXT,
  line INTEGER,
  created_at INTEGER NOT NULL,
  reason TEXT,
  bypassed_at INTEGER,
  expire_at INTEGER
) WITHOUT ROWID;
CREATE INDEX push_bypasses_pusher ON push_bypasses (pusher, expire_at);
-- Pruning reads by expiry: untaken placeholders (no expire_at) by age, taken ones by expire_at.
CREATE INDEX push_bypasses_expiry ON push_bypasses (expire_at, created_at);
