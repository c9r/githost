-- DB_ACCOUNTS v13: repos_fts is rewritten only when what it indexes changes. 0002's update trigger
-- fired on any column, so every hourly pushed_at bump (and each state_v or reach write) deleted
-- and reinserted the repository's FTS row on the one D1 primary every tenant's facts share
-- (projects/platform/notebooks/choke-points.md). Triggers are one line each (src/d1migrate.ts).
DROP TRIGGER IF EXISTS repos_fts_au;
CREATE TRIGGER IF NOT EXISTS repos_fts_au AFTER UPDATE OF name, description ON repo_facts BEGIN DELETE FROM repos_fts WHERE rowid = old.id; INSERT INTO repos_fts (rowid, name, description) VALUES (new.id, new.name, coalesce(new.description, '')); END;
