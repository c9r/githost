-- The owner's listing row (MECHANISMS.md §1, "Reading agents as a team"): one row per agent this
-- Tenant is home to, which the agents pages, GET /user/agents and GET /orgs/:org/agents read. Each
-- column is a copy of a fact that arrives here anyway: the agent's account stream (created, chain,
-- grant's stop, run, spend, retired) and this Tenant's own statuses. Written on change only.
--
-- path: the agent's chain of agents, root first, then itself, 16 hex digits per id: a subtree is one
-- range of the path index and the tree one read in path order, siblings in the order they were made.
-- Set from each agent's own chain fact (auth sends one to every agent a move reaches).
CREATE TABLE agent_listing (
  account_id INTEGER PRIMARY KEY,
  -- Its login's name part and display name (account/created, renamed, profile), and when it was made,
  -- so a page reads this row alone: null for one made before this table, which nothing here dates.
  login TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER,
  path TEXT NOT NULL,
  -- Its creator, from its chain (a person, or one of the owner's agents), and the person the chain
  -- starts from: an organization's agent whose person left the org is stopped (creatorLeft).
  creator_id INTEGER,
  head_id INTEGER,
  -- How many live agents it made here: kept on create, move and retire.
  created INTEGER NOT NULL DEFAULT 0 CHECK (created >= 0),
  revoked_at INTEGER,
  -- Its run as its compact state (account/run): until step 5's run transitions replace it.
  run_state TEXT NOT NULL DEFAULT 'none',
  run_since INTEGER,
  run_session TEXT,
  goal TEXT,
  -- Its stop, if one stands (account/grant's stopped): when, whose login, why in their words.
  stopped_at INTEGER,
  stopped_by TEXT,
  stopped_why TEXT,
  -- Its spend (account/spend), micro-dollars. Updated in place, never indexed.
  spent INTEGER,
  budget INTEGER,
  allotted INTEGER,
  exhausted_at INTEGER,
  -- The model and effort chosen for it and the most it may choose (account/model): null where nobody
  -- chose. models_allowed is a JSON array of model ids. What's running is the session's to say.
  model TEXT,
  effort TEXT,
  models_allowed TEXT,
  effort_max TEXT,
  -- Its newest status here: its sentence, the issue it names, when.
  status_id INTEGER,
  status_text TEXT,
  status_repo TEXT,
  status_repo_id INTEGER,
  status_number INTEGER,
  status_path TEXT,
  status_at INTEGER,
  -- When its run, stop, spent budget, readiness or status last changed: the changed order. Spend
  -- alone never moves it, so a spend tick touches no index.
  changed_at INTEGER NOT NULL,
  -- Suspended for a cause its owner can undo (a stop, a spent budget): what ready_for_you reads.
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1))
) STRICT;
CREATE INDEX agent_listing_path ON agent_listing (path);
CREATE UNIQUE INDEX agent_listing_login ON agent_listing (login COLLATE NOCASE);
CREATE INDEX agent_listing_changed ON agent_listing (changed_at, account_id);
CREATE INDEX agent_listing_ready ON agent_listing (changed_at, account_id) WHERE ready = 1;

-- Where filling in the agents this Tenant was already home to stands (listing-fill-ops.ts): those
-- with an id above `after` are still to come; null once all are in.
CREATE TABLE agent_listing_fill (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  after INTEGER
) STRICT;
INSERT INTO agent_listing_fill (id, after) VALUES (1, 0);
