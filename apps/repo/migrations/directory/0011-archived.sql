-- Whether each repository is archived, as repo/facts now carries it: the review lists that span
-- repositories (readReviews) leave an archived one's issues and pull requests out by default.
ALTER TABLE repos ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
-- The backfill: a repository archived before its facts carried this is asked to send them again
-- (directory-archived-ops.ts), a page of repositories a message, past `after` by id; the row goes
-- when the last page is asked. A Tenant with no repositories yet has nothing to ask, and no row.
CREATE TABLE archived_backfill (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  after INTEGER NOT NULL
);
INSERT INTO archived_backfill (id, after) SELECT 1, 0 WHERE EXISTS (SELECT 1 FROM repos);
