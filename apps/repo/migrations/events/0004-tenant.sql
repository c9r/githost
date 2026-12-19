-- The log is the one outbox (replication-ops.ts). Each row keeps, as of its write, the payer's Tenant
-- and the repository's transfer generation (where its Tenant items go, so a page that straddles a
-- transfer sends each side's to its own), and what the write means to each destination: the Tenant's
-- items and each recipient's notification, worked out in the write's transaction as the item stood
-- then, so the fan-out only sends them. One row, however many hear it. The cursor table was never read.
ALTER TABLE repo_events ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repo_events ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repo_events ADD COLUMN sends TEXT;
DROP TABLE repo_event_cursor;

-- The log past its window (90 days, GitHub's events API's; never before the fan-out has gone through
-- it): moved to R2 as immutable segments, a page each, and indexed here. Machinery rows (the stream's
-- puts) aren't kept in them.
CREATE TABLE event_segments (
  first_seq INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  events INTEGER NOT NULL,
  key TEXT NOT NULL
);
