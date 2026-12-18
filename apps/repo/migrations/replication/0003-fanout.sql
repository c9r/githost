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
-- items past its ack is behind, and the first wake queues its retry (ReplicationOps.resumeBehind).
-- Old seqs are each destination's own count, below any new item's (log seq x SLOTS), so the
-- receiver takes them first. Two epochs of one destination (a transfer mid-delivery) can't both be
-- held under one key: the older epoch's items, already for a Tenant no longer the payer, give way.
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
