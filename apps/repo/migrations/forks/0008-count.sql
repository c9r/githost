-- How many of this repository's direct forks are public and not deleted: GitHub's forks_count, kept in
-- the same transaction as the row it counts, so reading it is one row. A fork deleted (forks/head-gone,
-- told to its parent too) is marked gone and leaves the count; restored, it comes back. Forks deleted
-- before this was kept were never told here, so they stay counted.
ALTER TABLE forks ADD COLUMN gone INTEGER NOT NULL DEFAULT 0;
CREATE TABLE fork_count (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  public INTEGER NOT NULL
);
INSERT INTO fork_count (one, public)
  SELECT 1, COUNT(*) FROM forks WHERE visibility = 'public';
