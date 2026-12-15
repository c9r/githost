-- RunnerQueue aspect "sessions" v1 (src/runner-queue/sessions/sessions-sql.ts): the queue's view of
-- the sessions on its runner, and the agents' folders the runner last reported.
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  agent_login TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'asleep', 'stopping', 'ended')),
  native_id TEXT,
  since INTEGER NOT NULL,
  why TEXT
);
CREATE INDEX IF NOT EXISTS sessions_live ON sessions (since) WHERE state != 'ended';
CREATE INDEX IF NOT EXISTS sessions_ended ON sessions (since) WHERE state = 'ended';
-- Folders are the runner's, named by the agent's login as the runner reports them.
CREATE TABLE IF NOT EXISTS folders (
  agent_login TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  at INTEGER NOT NULL
);
