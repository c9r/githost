-- The said aspect (src/said/): this repository's copy of each status that named an issue here, said
-- by an agent with a role here. It's read by whoever reads the issues, as a comment is. The agent's
-- home keeps the original (the Tenant's status aspect); (home_id, status_id) names it there.
CREATE TABLE said (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  home_id INTEGER NOT NULL,
  status_id INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  text TEXT NOT NULL,
  -- The issue it named: a number, or an issue file's path. Both null only on a row that a removal
  -- made before the copy arrived.
  issue_number INTEGER,
  issue_path TEXT,
  assuming TEXT NOT NULL,
  -- 1 on the newest thing each agent said here.
  newest INTEGER NOT NULL DEFAULT 1,
  -- Removed: the words are gone (text and assuming are empty), and who and when stay.
  removed_by INTEGER,
  removed_at INTEGER,
  UNIQUE (home_id, status_id)
);
CREATE INDEX said_number ON said (issue_number, seq) WHERE issue_number IS NOT NULL;
CREATE INDEX said_path ON said (issue_path, seq) WHERE issue_path IS NOT NULL;
CREATE INDEX said_agent ON said (agent_id, seq);
CREATE INDEX said_newest ON said (seq) WHERE newest = 1;
CREATE INDEX said_newest_agent ON said (agent_id) WHERE newest = 1;
