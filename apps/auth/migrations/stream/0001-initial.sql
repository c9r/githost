-- The stream aspect of the Account Domain (src/stream/): the Account stream's events, in seq order,
-- held until the home Tenant acks them (repo's ingest, POST /replication/deliver).
CREATE TABLE StreamEvent (
  seq INTEGER PRIMARY KEY NOT NULL,
  -- The event as delivered, seq and at included (repo's Ingest.AccountEvent), JSON.
  event TEXT NOT NULL
) STRICT;

-- One row: the last seq given out, the last the Tenant acked, and when the queued delivery is due
-- (null: none queued). seq is counted here, not taken from the rowid, so pruning acked events never
-- lets a seq be given out twice.
CREATE TABLE StreamCursor (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  lastSeq INTEGER NOT NULL,
  acked INTEGER NOT NULL,
  dueAt INTEGER,
  CHECK (acked <= lastSeq)
) STRICT;

INSERT INTO StreamCursor (id, lastSeq, acked, dueAt) VALUES (1, 0, 0, NULL);
