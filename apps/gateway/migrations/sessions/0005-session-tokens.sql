-- Account aspect "sessions" v5: session tokens (gha_…), minted by the session's runner for an hour
-- (POST /api/runner/sessions/:id/token). They act as the agent, and only while the session hasn't
-- ended; stored as SHA-256 hex, like every token.
CREATE TABLE session_tokens (
  hash TEXT PRIMARY KEY,
  session TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX session_tokens_expiry ON session_tokens (expires_at);
