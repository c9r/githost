-- The status aspect (src/tenant/status/): what the agents homed here said they were on, one row each
-- time, kept for as long as the Tenant is. A row never changes, so a belief in it can be pointed at
-- by its status and its position in `assuming`. What an agent did is actor_feed's (views), joined
-- with this by agent and time and by nothing else.
CREATE TABLE status (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  -- Who had made the agent when it spoke (its chain's first link), so one creator's agents read as
  -- one index range; null when its home had no chain for it.
  creator_id INTEGER,
  -- The agent's session, when its credential was the session's own; null otherwise, never guessed.
  session TEXT,
  text TEXT NOT NULL,
  -- The issue it named: the repository (its id, and its name as the agent wrote it), and a number or
  -- an issue file's path. Only ever the agent's own word: an issue githost works out isn't kept here.
  issue_repo_id INTEGER,
  issue_repo TEXT,
  issue_number INTEGER,
  issue_path TEXT,
  -- What it's taking for granted: a JSON array of strings, one belief each.
  assuming TEXT NOT NULL,
  CHECK ((issue_repo_id IS NULL AND issue_repo IS NULL AND issue_number IS NULL AND issue_path IS NULL)
    OR (issue_repo_id IS NOT NULL AND issue_repo IS NOT NULL AND (issue_number IS NULL) <> (issue_path IS NULL)))
);
CREATE INDEX status_agent ON status (agent_id, seq);
CREATE INDEX status_creator ON status (creator_id, seq);
