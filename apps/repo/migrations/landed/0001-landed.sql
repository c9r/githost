-- What landed, by what it was for (src/tenant/landed): a row per outcome, its landings counted in
-- quarter hours, kept nine days after its last one. An outcome is the issue the pull request closes,
-- else the pull request; pushes straight to the default branch are one outcome a repository.
CREATE TABLE landed (
  repo_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull', 'push')),
  -- The issue's or the pull request's; 0 for pushes.
  number INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  -- The pull request that landed last; NULL for pushes.
  pull INTEGER,
  -- JSON {"<quarter hour since 1970>": landings}.
  quarters TEXT NOT NULL,
  PRIMARY KEY (repo_id, kind, number)
) WITHOUT ROWID;
CREATE INDEX landed_newest ON landed (last_at);
-- Every landing of a repository, in the same quarter hours: a reader's total adds up the
-- repositories they read.
CREATE TABLE landed_repos (
  repo_id INTEGER PRIMARY KEY,
  last_at INTEGER NOT NULL,
  quarters TEXT NOT NULL
);

-- Filling the tables with what landed before them, from the feed (landed-fill-ops.ts), newest first:
-- events from this seq on are in, or came after the tables did. NULL: done.
CREATE TABLE landed_fill (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  before INTEGER
);
INSERT INTO landed_fill (id, before) SELECT 1, MAX(seq) + 1 FROM feed_events;
