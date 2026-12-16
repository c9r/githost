-- The commit a pull's head stands for (commit_pushes.stands_for), or the head itself: a check that
-- changes there finds the pulls it counts for with one range of this index.
ALTER TABLE pulls ADD COLUMN code_oid TEXT;
UPDATE pulls SET code_oid = head_oid;
CREATE INDEX pulls_code_oid ON pulls (code_oid);
