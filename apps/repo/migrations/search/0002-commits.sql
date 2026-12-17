-- Commit search's index (search/commits-ops.ts): HEAD's branch's history, walked from its tip a
-- page at a time. A commit is kept whole (its message and signatures), so a result page is read
-- here, with no call. Commits that leave the branch stay searchable, as main's did.
CREATE TABLE IF NOT EXISTS commit_index (
  id INTEGER PRIMARY KEY,
  oid TEXT NOT NULL UNIQUE,
  tree TEXT NOT NULL,
  -- JSON array of the parents' ids.
  parents TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_email TEXT NOT NULL,
  author_date INTEGER NOT NULL,
  committer_name TEXT NOT NULL,
  committer_email TEXT NOT NULL,
  committer_date INTEGER NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS commit_index_committer_date ON commit_index (committer_date);
CREATE INDEX IF NOT EXISTS commit_index_author_date ON commit_index (author_date);
CREATE VIRTUAL TABLE IF NOT EXISTS commits_fts USING fts5(
  message,
  content = 'commit_index',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS commit_index_ai AFTER INSERT ON commit_index BEGIN
  INSERT INTO commits_fts (rowid, message) VALUES (new.id, new.message);
END;
-- The walk (one row): the tip whose history is indexed, and the walk in progress toward walk_tip,
-- its frontier the unindexed commits it still has to read from (a JSON array of ids).
CREATE TABLE IF NOT EXISTS commit_walk (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  indexed_tip TEXT,
  walk_tip TEXT,
  frontier TEXT NOT NULL DEFAULT '[]'
);
