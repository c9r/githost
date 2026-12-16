-- The agents whose commits a pass has read, each with when one last did. An issue file may name an
-- agent bare ("scout"), and whose agent that is comes from who has worked here; a project's own
-- authors are its last few commits', so one person's run of changes would forget it. Never pruned: an
-- agent that worked here did. For display only, as record-people.ts says of every commit's author.
CREATE TABLE record_workers (
  account_id INTEGER PRIMARY KEY,
  seen_at INTEGER NOT NULL
);
CREATE INDEX record_workers_seen ON record_workers (seen_at, account_id);
