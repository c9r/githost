-- The ci aspect, version 10. A registration names the attempt its dispatch runs (a re-run's dispatch
-- registers the run again for its next attempt), so a dispatch's claims reach that attempt's jobs
-- only: a superseded attempt's runner can't report, log or take tokens for the next one's (main tied
-- a report to the current attempt). Existing rows: each run's registrations in order are attempts 1,
-- 2, … as its re-runs made them.
ALTER TABLE ci_registrations ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
UPDATE ci_registrations SET attempt = (
  SELECT COUNT(*) FROM ci_registrations r
  WHERE r.run_id = ci_registrations.run_id
    AND (r.created_at < ci_registrations.created_at
      OR (r.created_at = ci_registrations.created_at AND r.dispatch_id <= ci_registrations.dispatch_id))
);
-- Dispatches sent and not yet registered, by when: the in-flight cap counts the recent ones
-- (ci-dispatch-ops.ts MAX_IN_FLIGHT) without walking every dispatch ever sent.
CREATE INDEX ci_dispatches_sent ON ci_dispatches (sent_at) WHERE state = 'sent';
