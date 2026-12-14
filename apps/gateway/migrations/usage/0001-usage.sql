-- Account aspect "usage" v1 (src/runners/usage-sql.ts): what a session's harness reported it used,
-- turn by turn, as reported (githost doesn't price or check it). On an agent's Account DO: each
-- session's sums by model, its recent turns (a repeat counts once) and what it's doing now, and the agent's
-- own sums by model across every session, kept when old sessions go. On a person's or org's: each
-- agent's sums and what it's doing, beside its compact state in the list.
CREATE TABLE session_usage (
  session TEXT NOT NULL,
  model TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_creation INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session, model)
) WITHOUT ROWID;
CREATE TABLE session_reports (
  session TEXT PRIMARY KEY,
  reports INTEGER NOT NULL,
  activity TEXT NOT NULL,
  activity_since INTEGER NOT NULL,
  -- The reported time of the turn that said it: an older turn sent late doesn't override it.
  activity_at INTEGER NOT NULL,
  reported_at INTEGER NOT NULL
) WITHOUT ROWID;
-- The turns each session reported, newest kept (usage-sql.ts KEEP_TURNS): a retry, or a late
-- duplicate, of one of them counts once.
CREATE TABLE session_turns (
  session TEXT NOT NULL,
  turn TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (session, turn)
) WITHOUT ROWID;
CREATE INDEX session_turns_at ON session_turns (session, at);
CREATE TABLE agent_usage (
  model TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_creation INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
ALTER TABLE agents ADD COLUMN usage TEXT;
ALTER TABLE agents ADD COLUMN activity TEXT;
ALTER TABLE agents ADD COLUMN activity_since INTEGER;
