-- Account aspect "sessions" v1 (src/runners/sessions-sql.ts). On an agent's Account DO: its
-- sessions, each on one runner, and its compact state (the state lists show). At most one session
-- live (starting, running or asleep); a stopping one may overlap the next while a renew runs.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  runner TEXT NOT NULL,
  runner_owner TEXT NOT NULL,
  harness TEXT NOT NULL DEFAULT 'claude-code',
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  started_by TEXT NOT NULL,
  goal TEXT,
  message TEXT,
  renews TEXT,
  native_id TEXT,
  workdir TEXT,
  ended_at INTEGER,
  ended_why TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS sessions_one_live ON sessions ((1))
  WHERE state IN ('starting', 'running', 'asleep');
CREATE INDEX IF NOT EXISTS sessions_started ON sessions (started_at);
CREATE TABLE IF NOT EXISTS session_state (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  session TEXT
);
-- On a person's or org's Account DO: each agent's compact state in its list.
ALTER TABLE agents ADD COLUMN session_state TEXT;
ALTER TABLE agents ADD COLUMN session_since INTEGER;
