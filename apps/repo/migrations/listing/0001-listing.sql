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

-- The agents this Tenant is already home to, from what it holds of them: the directory's accounts
-- (login, name, chain, revoked; the retired leave), reach's stop on each grant, and the newest status
-- each said and hasn't removed. Their run and spend arrive with their next account/run and
-- account/spend; until then a row shows neither. changed_at is 0, so they read after anything that
-- has changed since. Needs SQLite 3.44's ordered group_concat for the path, root first.
INSERT INTO agent_listing (account_id, login, name, created_at, path, creator_id, head_id, revoked_at,
  stopped_at, stopped_by, changed_at, ready)
SELECT a.account_id,
  CASE WHEN instr(a.login, '/') > 0 THEN substr(a.login, instr(a.login, '/') + 1) ELSE a.login END,
  a.name, NULL,
  printf('%016x', a.owner_id) || coalesce((
    SELECT group_concat(printf('%016x', c.value), '' ORDER BY c.key DESC)
    FROM json_each(CASE WHEN json_valid(a.chain) AND json_type(a.chain) = 'array' THEN a.chain
      ELSE '[]' END) c
    -- An agent's id (packages/directory AGENT_IDS): a person in the chain isn't a segment.
    WHERE c.type = 'integer' AND c.value >= 1099511627776), '') || printf('%016x', a.account_id),
  CASE WHEN json_valid(a.chain) AND json_type(a.chain, '$[0]') = 'integer'
    THEN json_extract(a.chain, '$[0]') END,
  CASE WHEN json_valid(a.chain) AND json_type(a.chain, '$[#-1]') = 'integer'
    AND json_extract(a.chain, '$[#-1]') < 1099511627776 THEN json_extract(a.chain, '$[#-1]') END,
  a.revoked_at, g.stopped_at, g.stopped_by, 0,
  CASE WHEN g.stopped_at IS NULL THEN 0 ELSE 1 END
FROM accounts a
JOIN tenant t ON t.tenant_id = a.owner_id
LEFT JOIN agent_grants g ON g.account_id = a.account_id
WHERE a.kind = 'Bot' AND a.retired_at IS NULL
ON CONFLICT DO NOTHING;

UPDATE agent_listing SET created = (
  SELECT count(*) FROM agent_listing m WHERE m.creator_id = agent_listing.account_id);

UPDATE agent_listing SET (status_id, status_text, status_repo, status_repo_id, status_number,
  status_path, status_at) = (
  SELECT s.seq, s.text, s.issue_repo, s.issue_repo_id, s.issue_number, s.issue_path, s.at
  FROM status s WHERE s.agent_id = agent_listing.account_id AND s.removed_at IS NULL
  ORDER BY s.seq DESC LIMIT 1);
