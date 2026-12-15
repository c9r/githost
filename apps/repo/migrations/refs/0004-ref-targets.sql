-- What each ref points at, peeled (a tag's commit, else its oid): resolving an abbreviated commit
-- id is two seeks on this index (RefsSql.targetsWithPrefix), never a walk of every ref.
CREATE INDEX refs_target ON refs (COALESCE(peeled, oid));
