-- The CI jobs that may use this repository's keys (keys-ops.ts, jobs): Repo's ci/pump writes one as it starts a
-- job whose workflow names a saved key, and removes it when the job ends or is stopped. A use is answered only
-- while the row is here and `ends_at` is ahead, and only for a key the row names, so the next use after the
-- job ends fails. A fork's run never gets one.
CREATE TABLE keys_jobs (
  job_id INTEGER PRIMARY KEY,
  ends_at INTEGER NOT NULL
);

CREATE TABLE keys_job_keys (
  job_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (job_id, number)
) WITHOUT ROWID;
