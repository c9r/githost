-- Search, per repository (projects/platform/notebooks/reads.md, "Amendment: what githost holds
-- globally"; docs/SEARCH.md). Everything a repository's search reads lives in its own Repo DO.
--
-- Issue and pull request text: external-content FTS5 over `issues` (title, body) and `comments`
-- (body), so no text is stored twice. Triggers keep them in step with every write path. Each
-- trigger acts only on rows at or below its watermark (meta `fts_issues_through`,
-- `fts_comments_through`): a repository with rows from before this migration is indexed by the
-- alarm's backfill a page at a time (src/search/repo.ts, ftsBackfill), which raises the watermark
-- as it goes and sets it to MAX_SAFE_INTEGER when done. So a row is indexed exactly once, by its
-- trigger or by the backfill, never by both, and an update to a row not yet indexed never
-- "deletes" tokens the index doesn't hold (which would corrupt an external-content table).
-- A repository with no issues (or comments) starts at MAX_SAFE_INTEGER: nothing to backfill.

CREATE VIRTUAL TABLE IF NOT EXISTS issues_fts USING fts5(title, body, content='issues', content_rowid='number');
CREATE VIRTUAL TABLE IF NOT EXISTS comments_fts USING fts5(body, content='comments', content_rowid='id');

INSERT OR REPLACE INTO meta (k, v)
  SELECT 'fts_issues_through', CASE WHEN EXISTS (SELECT 1 FROM issues) THEN '0' ELSE '9007199254740991' END;
INSERT OR REPLACE INTO meta (k, v)
  SELECT 'fts_comments_through', CASE WHEN EXISTS (SELECT 1 FROM comments) THEN '0' ELSE '9007199254740991' END;

CREATE TRIGGER IF NOT EXISTS issues_fts_ai AFTER INSERT ON issues
  WHEN new.number <= (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'fts_issues_through')
BEGIN
  INSERT INTO issues_fts (rowid, title, body) VALUES (new.number, new.title, new.body);
END;
CREATE TRIGGER IF NOT EXISTS issues_fts_ad AFTER DELETE ON issues
  WHEN old.number <= (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'fts_issues_through')
BEGIN
  INSERT INTO issues_fts (issues_fts, rowid, title, body) VALUES ('delete', old.number, old.title, old.body);
END;
CREATE TRIGGER IF NOT EXISTS issues_fts_au AFTER UPDATE OF title, body ON issues
  WHEN old.number <= (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'fts_issues_through')
BEGIN
  INSERT INTO issues_fts (issues_fts, rowid, title, body) VALUES ('delete', old.number, old.title, old.body);
  INSERT INTO issues_fts (rowid, title, body) VALUES (new.number, new.title, new.body);
END;

CREATE TRIGGER IF NOT EXISTS comments_fts_ai AFTER INSERT ON comments
  WHEN new.id <= (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'fts_comments_through')
BEGIN
  INSERT INTO comments_fts (rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER IF NOT EXISTS comments_fts_ad AFTER DELETE ON comments
  WHEN old.id <= (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'fts_comments_through')
BEGIN
  INSERT INTO comments_fts (comments_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
CREATE TRIGGER IF NOT EXISTS comments_fts_au AFTER UPDATE OF body ON comments
  WHEN old.id <= (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'fts_comments_through')
BEGIN
  INSERT INTO comments_fts (comments_fts, rowid, body) VALUES ('delete', old.id, old.body);
  INSERT INTO comments_fts (rowid, body) VALUES (new.id, new.body);
END;

-- Commits: what a query filters on, ~0.3 KB a commit; the message is indexed but not stored
-- (contentless FTS5), and a result page reads messages and signatures from git in one engine
-- call. Names and emails are lowercased, for author:/committer: filters.
CREATE TABLE IF NOT EXISTS commit_index (
  id INTEGER PRIMARY KEY,
  oid TEXT NOT NULL UNIQUE,
  author_name TEXT NOT NULL,
  author_email TEXT NOT NULL,
  author_date INTEGER NOT NULL,
  committer_name TEXT NOT NULL,
  committer_email TEXT NOT NULL,
  committer_date INTEGER NOT NULL,
  parents INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS commit_index_date ON commit_index (committer_date);
CREATE VIRTUAL TABLE IF NOT EXISTS commits_fts USING fts5(message, content='', contentless_delete=1);
-- The commit walk (one row): the tip whose history is indexed, and the walk in progress
-- (walk_tip and its frontier, a JSON array of commit ids). src/search/repo.ts, addCommitPage.
CREATE TABLE IF NOT EXISTS commit_walk (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  indexed_tip TEXT,
  walk_tip TEXT,
  frontier TEXT
);

-- Code: the default branch's index at commit `indexed`, as at most 8 segments in R2
-- (search/<key>/…). One row. Superseded segments wait in code_garbage for GRACE_MS, so a query
-- already reading them finishes, then go in one batched R2 delete.
CREATE TABLE IF NOT EXISTS code_index (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  indexed TEXT NOT NULL,
  segments TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  stats TEXT
);
CREATE TABLE IF NOT EXISTS code_garbage (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
