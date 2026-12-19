-- Where the comparison of two role rules has got to (src/role-compare/): one row, its place among the
-- accounts (and within that account's Tenant), and what it has counted. `run` goes up to start over.
-- It goes with the comparison, once the new rule decides.
CREATE TABLE role_compare (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  run INTEGER NOT NULL,
  account_id INTEGER NOT NULL DEFAULT 0,
  agent_id INTEGER NOT NULL DEFAULT 0,
  repo_id INTEGER NOT NULL DEFAULT 0,
  -- Asks in a row this account's Tenant hasn't answered.
  misses INTEGER NOT NULL DEFAULT 0,
  tenants INTEGER NOT NULL DEFAULT 0,
  unanswered INTEGER NOT NULL DEFAULT 0,
  pairs INTEGER NOT NULL DEFAULT 0,
  roles INTEGER NOT NULL DEFAULT 0,
  reviews INTEGER NOT NULL DEFAULT 0,
  limits INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER
) STRICT;
INSERT INTO role_compare (one, run) VALUES (1, 0);
