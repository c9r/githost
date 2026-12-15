-- A deleted repository (repo's 90-day window, program projects/platform/notebooks/undo.md): `deleted`
-- holds the name, hides the row from every read but the owner's deleted list, and isn't the sweep's
-- (repo's own purge ends it, through releaseRepo). SQLite can't change a CHECK in place, so the table
-- is rebuilt with its rows, its indexes and its AUTOINCREMENT sequence, so an id is never reused.
CREATE TABLE repos_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'deleting', 'deleted')),
  at INTEGER NOT NULL
);
INSERT INTO repos_next (id, owner_id, name, name_lc, created_at, state, at)
  SELECT id, owner_id, name, name_lc, created_at, state, at FROM repos;
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'repos_next', seq FROM sqlite_sequence WHERE name = 'repos'
  AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'repos_next');
UPDATE sqlite_sequence SET seq = max(seq, (SELECT seq FROM sqlite_sequence WHERE name = 'repos'))
  WHERE name = 'repos_next' AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'repos');
DROP TABLE repos;
ALTER TABLE repos_next RENAME TO repos;
CREATE UNIQUE INDEX repos_owner_name ON repos (owner_id, name_lc);
-- The sweep's: unfinished creates and deletes only.
CREATE INDEX repos_unsettled ON repos (state, at) WHERE state IN ('pending', 'deleting');
-- An owner's deleted repositories, newest first (deletedRepos).
CREATE INDEX repos_deleted ON repos (owner_id, at DESC, id DESC) WHERE state = 'deleted';
