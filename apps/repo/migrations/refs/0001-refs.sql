-- The repository's refs and their attributed log. Written only by the refs aspect, inside the
-- transaction of the push, merge or commit that moves them.
CREATE TABLE refs (
  name TEXT PRIMARY KEY,
  oid TEXT NOT NULL,
  -- An annotated tag's target commit, or null.
  peeled TEXT
);

-- Every ref update, in order, with who made it: acceptance's GET /log.
CREATE TABLE ref_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL,
  old TEXT NOT NULL,
  new TEXT NOT NULL,
  agent_id INTEGER,
  agent_owner_id INTEGER,
  -- What they could do, whom they answered to, and what set it off (acts).
  act INTEGER NOT NULL,
  at INTEGER NOT NULL
);

-- Who first pushed each commit (provenance's and the record's source).
CREATE TABLE commit_pushes (
  oid TEXT PRIMARY KEY,
  agent_id INTEGER,
  act INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL
);
