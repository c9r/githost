-- The stream from the log (program notebooks/events-log.md): the log is the one outbox. A write
-- appends its event and queues one coalesced fan-out; the fan-out reads the log past its cursor and
-- calls each destination object once. A destination that answers costs the repository no row. One
-- that fails is behind: its cursor row here, and its items held in order until it takes them.
-- How far the fan-out has gone: the last item's seq (replication-ops.ts SLOTS) every destination
-- was sent or holds.
CREATE TABLE stream_fanout (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  done INTEGER NOT NULL
);
-- The log already written was sent by the old outbox (what it still owed is carried over below):
-- the fan-out starts past it. 1024 is replication-ops.ts SLOTS.
INSERT INTO stream_fanout (id, done)
  SELECT 1, MAX(seq) * 1024 + 1023 FROM repo_events HAVING MAX(seq) IS NOT NULL;
-- A receiver skips a seq it has gone past, and the old outbox counted each destination's items by
-- itself, some with no event of their own: the log's next seq starts past every one of them.
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'repo_events', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'repo_events');
UPDATE sqlite_sequence
  SET seq = MAX(seq, (SELECT COALESCE(MAX(last_seq), 0) / 1024 FROM replication_cursor))
  WHERE name = 'repo_events';
-- The newest row is where a transfer finds the payer before it (events-sql.ts lastPayer), and rows
-- from before events/4 don't say theirs: the old outbox's newest Tenant stream does.
UPDATE repo_events SET (tenant_id, epoch) =
    (SELECT target_id, epoch FROM replication_cursor WHERE kind = 'tenant' ORDER BY epoch DESC LIMIT 1)
  WHERE seq = (SELECT MAX(seq) FROM repo_events)
    AND EXISTS (SELECT 1 FROM replication_cursor WHERE kind = 'tenant');
-- A destination object behind: `<kind>:<id>` (the Tenant's tenantId, an Inbox's accountId), the
-- epoch its items are for, and the failures in a row. Gone when it has taken everything held.
CREATE TABLE stream_behind (
  dest TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('tenant', 'inbox')),
  target_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
-- What a destination behind hasn't taken yet, in seq order, each item whole (seq and at included).
CREATE TABLE stream_held (
  dest TEXT NOT NULL,
  seq INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  item TEXT NOT NULL,
  PRIMARY KEY (dest, seq)
) WITHOUT ROWID;

-- What the old outbox still owed when this applied is carried over as held: each destination with
-- items past its ack is behind, and its retry is queued next (replication/4, replication-sql.ts).
-- Old seqs are each destination's own count, below any new item's (log seq x SLOTS), so the
-- receiver takes them first. An Inbox is the same destination on both sides of a transfer, so one
-- behind at the transfer and still at this can owe two epochs, each counted from 1: the newer keeps
-- a seq both use, and the Inbox refuses an older epoch's items after a newer's (410), as it did the
-- old outbox's. What it misses is what it was told from before that transfer.
INSERT OR IGNORE INTO stream_held (dest, seq, epoch, item)
  SELECT c.kind || ':' || c.target_id, o.seq, c.epoch, o.event
  FROM replication_out o JOIN replication_cursor c ON c.dest = o.dest
  WHERE o.seq > c.acked
  ORDER BY c.epoch DESC;
INSERT OR IGNORE INTO stream_behind (dest, kind, target_id, attempt)
  SELECT DISTINCT c.kind || ':' || c.target_id, c.kind, c.target_id, 0
  FROM replication_cursor c
  WHERE EXISTS (SELECT 1 FROM replication_out o WHERE o.dest = c.dest AND o.seq > c.acked);
DROP TABLE replication_out;
DROP TABLE replication_cursor;
