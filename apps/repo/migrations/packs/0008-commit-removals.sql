-- Removing a commit for good (packs/removal-ops.ts; program design/remove-commit.md): one row a
-- removal. `commit_oid` is what was asked to go, held while the removal runs and readable by
-- administrators only. `job_id` is its look (a pack job of kind `reaches`), whose answer stays on
-- that job's row. `state`: looking until the look swaps, then shown (what's in the way, nothing
-- changed), or refused (not a commit stored here), or failed (the look couldn't run).
CREATE TABLE commit_removals (
  id INTEGER PRIMARY KEY,
  commit_oid TEXT,
  state TEXT NOT NULL CHECK (state IN ('looking', 'shown', 'refused', 'failed')),
  asked_by_id INTEGER NOT NULL,
  asked_by_owner_id INTEGER,
  asked_at INTEGER NOT NULL,
  job_id TEXT,
  error TEXT
);
-- At most one removal is looking at a time.
CREATE UNIQUE INDEX commit_removals_looking ON commit_removals (state) WHERE state = 'looking';
