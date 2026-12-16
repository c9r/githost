-- The commit the head and the base share, as the engine found it with the rest. A base that only gained
-- issues and comments since (commit_pushes.stands_for) holds the same code there, so a rule that wants
-- the head up to date reads it as up to date.
ALTER TABLE merge_checks ADD COLUMN base_oid TEXT;
