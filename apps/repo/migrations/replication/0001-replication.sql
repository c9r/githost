-- The replication aspect (program event-path.md, piece A): what this repository owes each place its
-- stream goes, in order, until that place acks it. A destination is `<kind>:<id>@<epoch>`: the
-- payer's Tenant (`tenant`) at the repository's transfer generation, so a transfer starts a new
-- stream. Rows are written in the transaction of the change they report, and pruned once acked.
CREATE TABLE replication_out (
  dest TEXT NOT NULL,
  seq INTEGER NOT NULL,
  -- The Tenant's event, whole (seq and at included), as JSON.
  event TEXT NOT NULL,
  PRIMARY KEY (dest, seq)
);
CREATE TABLE replication_cursor (
  dest TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('tenant')),
  target_id INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  acked INTEGER NOT NULL DEFAULT 0,
  -- The queued delivery's time: at most one is queued per destination.
  due_at INTEGER
);
