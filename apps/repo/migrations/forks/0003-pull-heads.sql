-- The heads of pull requests from forks that this repository has stored itself (forks-copy.ts): a pull
-- stays readable and mergeable once its author loses the fork. One row for each such pull.
CREATE TABLE fork_pull_heads (
  number INTEGER PRIMARY KEY,
  -- The last head stored here, with all it reaches: null until the first copy. A root of reclaim's.
  held_oid TEXT,
  -- The bytes of the packs its copies stored, against the most one pull may take.
  bytes INTEGER NOT NULL DEFAULT 0,
  -- A head that couldn't be stored, and why: 'too-large', 'over-limit', 'unreadable', 'gone' or 'failed'.
  missing_oid TEXT,
  missing TEXT,
  -- When the pull's one forks/copy-head message is due: null when none is queued.
  due INTEGER
);
CREATE INDEX fork_pull_heads_held ON fork_pull_heads (held_oid);
