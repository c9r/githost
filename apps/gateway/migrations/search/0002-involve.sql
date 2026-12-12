-- Repo aspect "search" v2: involvement (projects/platform/notebooks/search.md, S3). Who an issue
-- or pull request has mentioned, kept as each mention is written (issues/store.ts record()), so
-- an event's involvement snapshot (search/involve.ts) names everyone ever mentioned without
-- reading every comment. Author, assignees, requested reviewers and commenters are read live.
-- `involve_backfill_through`: the open items, by number, already sent to their people's Inbox
-- DOs by the alarm's backfill (search/involve.ts involveBackfill); ALL when there is nothing to send.
CREATE TABLE IF NOT EXISTS issue_mentions (
  issue INTEGER NOT NULL,
  login TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (issue, login)
);
INSERT OR REPLACE INTO meta (k, v)
  SELECT 'involve_backfill_through', CASE WHEN EXISTS (SELECT 1 FROM issues) THEN '0' ELSE '9007199254740991' END;
-- The backfill runs as a bounded alarm pass (src/retention.ts), due at once where there are items.
INSERT OR IGNORE INTO _retention (pass, due) SELECT 'search_involve', 0 WHERE EXISTS (SELECT 1 FROM issues);
-- What each item's last snapshot carried (search/involve.ts involveChanged): an event sends one only
-- when the fields the index filters on change, or updated_at has moved INVOLVE_STEP_MS since; a
-- comment alone sends nothing. Derived, so export leaves it out (repo/export.ts NOT_EXPORTED) and
-- a restored repository sends each item at its next event.
CREATE TABLE IF NOT EXISTS _involve_sent (
  issue INTEGER PRIMARY KEY,
  digest TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
