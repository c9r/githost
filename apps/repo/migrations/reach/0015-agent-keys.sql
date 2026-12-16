-- For the keys people save for agents (src/keys). `ended_at` is when this home last heard that the agent
-- has no grant at all (revoked or retired): a key it was given before then isn't its again if it's
-- restored. NULL: never.
ALTER TABLE agent_grants ADD COLUMN ended_at INTEGER;

-- The repositories where a person has let the agent use a key, written before the use is. Which keys, and
-- whether it still may, are the repository's to say: a row here is never taken as a use, and stays when
-- the use goes, so it can be too many and never too few.
CREATE TABLE agent_keys (
  agent_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (agent_id, repo_id)
) WITHOUT ROWID;
