-- The repository: one row, written only by the repo aspect.
CREATE TABLE repo (
  repo_id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  homepage TEXT,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'internal')),
  default_branch TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('live', 'deleted', 'deleting')),
  generation INTEGER NOT NULL,
  parent_id INTEGER,
  settings TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  pushed_at INTEGER
);

-- The delete saga's job row (program notebooks/repo-domain-sagas.md): its presence is the tombstone's job.
-- Its window's parts (marked, drained, uncounted) run at the delete; its purge's (purge_drained,
-- unlisted, released, then the wipe) only once purged_at is set, by an admin's purge or at
-- restorable_until. A restore deletes the row.
CREATE TABLE repo_deletion (
  repo_id INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  restorable_until INTEGER NOT NULL,
  by_id INTEGER,
  last_seq INTEGER NOT NULL,
  marked INTEGER NOT NULL DEFAULT 0,
  drained INTEGER NOT NULL DEFAULT 0,
  uncounted INTEGER NOT NULL DEFAULT 0,
  purged_at INTEGER,
  purged_by INTEGER,
  purge_drained INTEGER NOT NULL DEFAULT 0,
  unlisted INTEGER NOT NULL DEFAULT 0,
  released INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

-- The restore saga's job row: the payer's reservation (taken before the restore), the directory row
-- back to ready, then the reservation settled.
CREATE TABLE repo_restore (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  reservation_id TEXT NOT NULL,
  relisted INTEGER NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  started_at INTEGER NOT NULL
);

-- The transfer saga's job row, when the payer changes: settles the old payer after the move.
CREATE TABLE repo_transfer (
  generation INTEGER PRIMARY KEY,
  from_id INTEGER NOT NULL,
  from_tenant INTEGER NOT NULL,
  to_id INTEGER NOT NULL,
  to_tenant INTEGER NOT NULL,
  reservation_id TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  uncounted INTEGER NOT NULL DEFAULT 0,
  relisted INTEGER NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  started_at INTEGER NOT NULL
);
