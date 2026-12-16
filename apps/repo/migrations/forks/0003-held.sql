-- The packs this repository borrows in the network's ledger for a deleted private head, and never
-- lists (forks-adopt.ts): one row per (key, head). The ledger has one borrow per repository
-- whatever it's for, so it goes back only when no listed pack and no other head needs the key. A
-- head whose pull couldn't be adopted keeps its rows until this repository's own purge.
-- A merge-upstream holds the packs it borrows the same way, under this repository's own id, from
-- before its borrow until it lists them.
CREATE TABLE fork_held (
  key TEXT NOT NULL,
  head_repo_id INTEGER NOT NULL,
  PRIMARY KEY (key, head_repo_id)
) WITHOUT ROWID;
