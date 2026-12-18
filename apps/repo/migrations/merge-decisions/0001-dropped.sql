-- The merge-decisions aspect: decisions are gone, so no auto-merge is turned on by approving one, and
-- merge's auto_merge no longer keeps the decision that did (merge/0002's column).
-- carried: nothing, on purpose. The column held only that decision's id. An auto-merge that had one merged
-- only while its decision held, and nothing can say that now, so it's turned off, for whoever wants it to
-- turn on again. One turned on directly stays on.
DELETE FROM auto_merge WHERE decision IS NOT NULL;
ALTER TABLE auto_merge DROP COLUMN decision;
