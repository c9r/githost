-- The merge aspect, version 2: an auto-merge turned on by approving a merge decision keeps the
-- decision's id, so it merges only while that decision holds for the pull's head (src/decisions).
-- NULL: turned on directly.
ALTER TABLE auto_merge ADD COLUMN decision INTEGER;
