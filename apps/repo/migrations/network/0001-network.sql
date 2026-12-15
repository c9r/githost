-- A fork network's ledger (forks.md): who borrows which pack. A pack's owner (the repository whose
-- prefix holds it, `r<id>/…`) is never a row: it holds its own packs until it releases them.
CREATE TABLE pack_borrows (
  key TEXT NOT NULL,
  holder INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (key, holder)
) WITHOUT ROWID;

-- Packs their owner released while a borrower still held them: deleted when the last one releases.
CREATE TABLE pack_orphans (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL
) WITHOUT ROWID;
