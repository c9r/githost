-- The ci aspect, version 21: what a running job's GITHUB_TOKEN has used of the API this hour
-- (docs/api/rate-limits.md). Kept here, where the job is known to be live, rather than at an account:
-- a job has none. A row is swept once its hour has passed, so the table holds only recent jobs.
CREATE TABLE ci_job_rates (
  job_id INTEGER PRIMARY KEY,
  -- The hour's end, epoch seconds.
  reset INTEGER NOT NULL,
  core INTEGER NOT NULL,
  graphql INTEGER NOT NULL,
  -- Writes in the hour, and in the minute that ends at minute_reset (epoch seconds).
  writes INTEGER NOT NULL,
  minute_reset INTEGER NOT NULL,
  minute_writes INTEGER NOT NULL
);

CREATE INDEX ci_job_rates_reset ON ci_job_rates (reset);
