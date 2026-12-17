-- The ci aspect, version 17: workflow run artifacts (ci-artifacts-ops.ts). A job of a run's current
-- attempt uploads an artifact as one R2 multipart upload at `ci/<repo>/artifacts/<id>`, which
-- RepoService drives; the row is reserved first, with every check, and is ready once the upload
-- completes at the size it declared. A run holds at most 500 uploading or ready artifacts.
--
-- state: uploading (reserved, its multipart upload open), ready (listed and downloadable),
-- expired (listed, its bytes gone), failed (an upload that didn't complete; never listed),
-- deleted (gone from the API; its bytes deleted).

CREATE TABLE ci_artifacts (
  artifact_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  job_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  digest TEXT,
  state TEXT NOT NULL CHECK (state IN ('uploading', 'ready', 'expired', 'failed', 'deleted')),
  overwrite INTEGER NOT NULL DEFAULT 0,
  -- R2's multipart upload id, set once RepoService started the upload.
  upload_id TEXT,
  -- The owner's storage reservation, settled when the upload completes.
  reservation_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A run's artifacts: the 500 count, a name's clash, the run's list.
CREATE INDEX ci_artifacts_run ON ci_artifacts (run_id, state, name);

-- The repository's list, newest first, and the expiry sweep's batch, oldest first.
CREATE INDEX ci_artifacts_state ON ci_artifacts (state, expires_at);

-- A job's step summary (GITHUB_STEP_SUMMARY), at most 1 MiB of markdown, at
-- `ci/<repo>/summaries/<job id>`: one row once its runner stored one, the latest kept.
CREATE TABLE ci_summaries (
  job_id INTEGER PRIMARY KEY,
  bytes INTEGER NOT NULL,
  at INTEGER NOT NULL
);
