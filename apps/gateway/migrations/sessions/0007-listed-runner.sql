-- Account aspect "sessions" v7: on a person's or org's Account DO, the runner each agent's live
-- session is on, beside its compact state, so a start that names no runner can pick one by its
-- live sessions in one read (runners-sql.ts pick). Null for none, and for an agent whose state
-- was last told before this column: it counts once its state next moves.
ALTER TABLE agents ADD COLUMN session_runner TEXT;
CREATE INDEX IF NOT EXISTS agents_session_runner ON agents (session_runner)
  WHERE session_runner IS NOT NULL;
