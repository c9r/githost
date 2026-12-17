-- The newest pack jobs by start (packs-sql.ts selectLastEndedKind, selectLastReclaimJob, the removed
-- listing's): read from the newest down, not across every job the repository ever ran.
CREATE INDEX pack_jobs_started ON pack_jobs (started_at);
