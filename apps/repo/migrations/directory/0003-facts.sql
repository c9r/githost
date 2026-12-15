-- The directory's repository facts (event-path.md, piece B), from Repo's repo/facts: what a listing
-- shows beyond the name, and GitHub's `updated` and `pushed` orders. pushed_at is 0 until the first
-- push (the entry answers null), so its keyset never compares a null.
ALTER TABLE repos ADD COLUMN description TEXT;
ALTER TABLE repos ADD COLUMN default_branch TEXT;
ALTER TABLE repos ADD COLUMN parent_id INTEGER;
ALTER TABLE repos ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repos ADD COLUMN pushed_at INTEGER NOT NULL DEFAULT 0;
UPDATE repos SET updated_at = created_at;
CREATE INDEX repos_by_updated ON repos (updated_at, repo_id);
CREATE INDEX repos_by_pushed ON repos (pushed_at, repo_id);
CREATE INDEX repos_owner_by_updated ON repos (owner_id, updated_at, repo_id);
CREATE INDEX repos_owner_by_pushed ON repos (owner_id, pushed_at, repo_id);
