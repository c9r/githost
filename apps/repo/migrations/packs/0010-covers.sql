-- A clone's cover (packs/cover-ops.ts; program design/clone-cover.md): one pack of everything the
-- advertised refs reached when its roots were read, built by the engine as a job and stored at `key`,
-- which every full clone streams when the live packs can't be streamed as they are. At most one is
-- being built and one is ready.
--   packs: the live keys it was built from (JSON); it's served only while every one is still live,
--     so the packs listed since hold nothing it does (their duplicates were counted against these);
--   log_seq: ref_log's last seq as its roots were read; it's served only while no ref has moved
--     away since (refs-sql.ts movedAwaySince), so it never carries what no ref reaches;
--   state: running (its job), reported, ready, failed, or dropped (its key is garbage).
CREATE TABLE pack_covers (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (
    state IN ('running', 'reported', 'ready', 'failed', 'dropped')
  ),
  key TEXT NOT NULL,
  packs TEXT NOT NULL,
  log_seq INTEGER NOT NULL,
  objects INTEGER,
  bytes INTEGER,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  result TEXT,
  error TEXT
);
CREATE UNIQUE INDEX pack_covers_building ON pack_covers ((0))
WHERE
  state IN ('running', 'reported');
CREATE UNIQUE INDEX pack_covers_ready ON pack_covers ((0))
WHERE
  state = 'ready';

-- The advertised oids a cover is of: a full clone's haves against the packs listed since.
CREATE TABLE pack_cover_heads (
  cover_id INTEGER NOT NULL,
  oid TEXT NOT NULL,
  PRIMARY KEY (cover_id, oid)
) WITHOUT ROWID;
