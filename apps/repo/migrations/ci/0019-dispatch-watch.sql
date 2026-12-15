-- The ci aspect, version 19: the sent dispatches whose runner the Repo still waits to hear from, and
-- when it last did (any runner route of the dispatch). A runner that dies says nothing more: once
-- it's been silent DISPATCH_GRACE_MS, ci/dispatch ends what it left (its queued runs, its runs'
-- unfinished jobs) failed, rather than leaving them queued for good. A row goes when its dispatch is
-- judged, so the table holds only CI in flight.
CREATE TABLE ci_dispatch_watch (
  dispatch_id TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX ci_dispatch_watch_seen ON ci_dispatch_watch (seen_at);

-- Those sent before this version, as sent then: the first steps judge them, a batch a step.
INSERT INTO ci_dispatch_watch (dispatch_id, seen_at)
  SELECT dispatch_id, COALESCE(sent_at, created_at) FROM ci_dispatches WHERE state = 'sent';
