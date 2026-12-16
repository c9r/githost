-- What a read by id may be given (program design/clone-carries.md, steps 3 and 4): what the last
-- scan's roots reached, a sorted set of ids the engine stores in R2 beside the packs, and what the
-- packs listed since that scan hold.
--
-- The set in force: its key, and the highest pack seq listed before the scan began copying its
-- roots. A pack with a higher seq was listed since.
CREATE TABLE pack_reach (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL
);

-- A scan's set while it runs: the key it's stored under, and the seq as its roots' copy began.
ALTER TABLE pack_jobs ADD COLUMN reach_key TEXT;
ALTER TABLE pack_jobs ADD COLUMN reach_seq INTEGER;

-- A pack only the set in force vouches for, whatever its seq: a merge of packs the set judged,
-- some holding what it found unreachable, with packs listed since.
ALTER TABLE packs ADD COLUMN judged INTEGER NOT NULL DEFAULT 0;
