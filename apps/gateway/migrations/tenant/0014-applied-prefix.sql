-- Tenant aspect "tenant" v14: how far each repository's events have been applied without a gap.
-- notify waits until the index has applied an event's predecessors (readersOf `behind`), and
-- queues deliver in any order, so seen_seq (the highest seq seen) can pass a seq still on its way.
-- applied_seq is the highest seq with every one below it applied; seq_early holds those applied
-- above it, until the gap fills, or until it is GAP_MS old and counts as lost (src/tenant.ts).
-- Rows from before start from what they've seen.
ALTER TABLE repos ADD COLUMN applied_seq INTEGER NOT NULL DEFAULT 0;
UPDATE repos SET applied_seq = seen_seq;
CREATE TABLE IF NOT EXISTS seq_early (
  rid INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (rid, seq)
) WITHOUT ROWID;
