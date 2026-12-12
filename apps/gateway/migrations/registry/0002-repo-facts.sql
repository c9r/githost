-- Registry aspect "registry" v2: what repository search finds, shows and sorts by, one row per
-- repository beside its name (projects/platform/notebooks/search.md, S2). createRepo makes the
-- row and deleteRepo drops it; the index consumer writes the rest from the Repo DO's state message
-- (Registry.indexGrants): description and default branch when its `v` is newer than state_v,
-- pushed_at only when it moves an hour or more. Mirrored to DB_ACCOUNTS, whose repos_fts serves
-- GET /search/repositories. A table of its own, not columns on repos: D1's copy of it is made by
-- a file that must be safe to run again, and ALTER TABLE ADD COLUMN isn't.
CREATE TABLE IF NOT EXISTS repo_facts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  default_branch TEXT,
  pushed_at INTEGER,
  state_v INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO repo_facts (id, name) SELECT id, name FROM repos;
-- The mirror's triggers are made after the migrations (src/mirror.ts), so these rows are queued here.
INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'repo_facts', json_array(id) FROM repo_facts;
