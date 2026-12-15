-- The pack aspect's tables (plat-pack's design; the gateway's shapes): the repository's packs, the
-- ones waiting to be deleted, the pushes between start and commit, and its named work.

-- The live packs, oldest first by seq. `duplicates` > 0 when a pack may share objects with another
-- (it can't be streamed as is). `bottom` and `heads` are its cut (comma-separated oids), recorded only
-- for a pack with no duplicates; `merged`, a repack's inputs (comma-separated keys).
CREATE TABLE packs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  objects INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  duplicates INTEGER NOT NULL DEFAULT 1,
  agent TEXT NOT NULL,
  at INTEGER NOT NULL,
  bottom TEXT,
  heads TEXT,
  merged TEXT
);

-- Packs no ref needs any more, deleted from R2 after the grace by collect.
CREATE TABLE pack_garbage (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  reason TEXT
);

-- A push between /git/receive/start and /git/receive/commit (system-design.md, Push): its pack's
-- key, the Tenant's reservation, and when it expires unless committed (packs/receive-expire).
CREATE TABLE receives (
  id TEXT PRIMARY KEY,
  pack_key TEXT NOT NULL,
  reservation TEXT NOT NULL,
  exp INTEGER NOT NULL
);

-- The aspect's named work. The row `forget` holds, in `cursor`, the keys every grant's
-- scope.forget names until the engine echoes them in `forgotten` (a JSON array).
CREATE TABLE pack_work (
  name TEXT PRIMARY KEY,
  due_at INTEGER,
  cursor TEXT
);
