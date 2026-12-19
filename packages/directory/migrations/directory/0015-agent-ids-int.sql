-- Owned agents' ids now start at 2^30 and stay under 2^31, GraphQL's Int (directory read.ts
-- AGENT_IDS): `gh` asks every assignee's databaseId, and an id past Int failed its whole query. The
-- two tables whose CHECK held agents' ids at 2^40 and above are rebuilt to take the new range; rows
-- made before it keep their ids, which still pass.
CREATE TABLE agents_next (
  id INTEGER PRIMARY KEY CHECK (id >= 1073741824),
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  retired_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  mark_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  maker_id INTEGER,
  placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1))
);
INSERT INTO agents_next (id, owner_id, name, name_lc, retired_at, revoked, mark_at, created_at, maker_id, placeholder)
  SELECT id, owner_id, name, name_lc, retired_at, revoked, mark_at, created_at, maker_id, placeholder FROM agents;
DROP TABLE agents;
ALTER TABLE agents_next RENAME TO agents;
CREATE INDEX agents_owner_name ON agents (owner_id, name_lc);

CREATE TABLE agent_reach_next (
  id INTEGER PRIMARY KEY CHECK (id >= 1073741824),
  owner_id INTEGER NOT NULL,
  repos INTEGER NOT NULL
);
INSERT INTO agent_reach_next (id, owner_id, repos) SELECT id, owner_id, repos FROM agent_reach;
DROP TABLE agent_reach;
ALTER TABLE agent_reach_next RENAME TO agent_reach;
