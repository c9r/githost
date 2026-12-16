-- Removing a commit for good (packs/removal-ops.ts; program design/remove-commit.md): one row a
-- removal. `commit_oid` is what was asked to go, held while the removal runs and readable by
-- administrators only. Each step is a pack job of kind `reaches`: `job_id` is the one running now
-- (null between steps), and the look's and the count's answers stay on their jobs' rows
-- (`look_job_id`, `count_job_id`). `state`, in order:
--   looking: what's in the way (branches, tags, open pulls...), with the look for copies;
--   shown: something is in the way, or the look couldn't tell; nothing changed, and it ends here;
--   counting: nothing is in the way, and what confirming lets go of is being counted;
--   ready: counted, waiting for an administrator to confirm;
--   refused: not a commit stored here; failed: a step couldn't run.
-- (confirmed, stopped, removing and gone come with confirming.)
CREATE TABLE commit_removals (
  id INTEGER PRIMARY KEY,
  commit_oid TEXT,
  state TEXT NOT NULL CHECK (
    state IN (
      'looking',
      'shown',
      'counting',
      'ready',
      'confirmed',
      'stopped',
      'removing',
      'gone',
      'refused',
      'failed'
    )
  ),
  asked_by_id INTEGER NOT NULL,
  asked_by_owner_id INTEGER,
  asked_at INTEGER NOT NULL,
  job_id TEXT,
  look_job_id TEXT,
  count_job_id TEXT,
  error TEXT
);
-- At most one removal is under way at a time: its steps take the repository's one pack job.
CREATE UNIQUE INDEX commit_removals_under_way ON commit_removals ((0))
WHERE
  state IN ('looking', 'counting', 'confirmed', 'removing');
