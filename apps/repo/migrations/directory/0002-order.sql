-- GitHub's orders for repository lists (platform-lead, 2026-12-14): full_name, which within one
-- owner is the lowercased name, and created. Each is a keyset on (key, repo_id) over its own index,
-- so a page is a bounded read at any size and never an offset. created_at comes from repo/created's
-- `at`.
ALTER TABLE repos ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repos ADD COLUMN name_lc TEXT GENERATED ALWAYS AS (lower(name)) VIRTUAL;
CREATE INDEX repos_by_name ON repos (name_lc, repo_id);
CREATE INDEX repos_by_created ON repos (created_at, repo_id);
-- One owner's repositories (a person's Tenant also holds their agents').
CREATE INDEX repos_owner_by_name ON repos (owner_id, name_lc, repo_id);
CREATE INDEX repos_owner_by_created ON repos (owner_id, created_at, repo_id);
