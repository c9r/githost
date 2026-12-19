-- A computer's credential found where it leaked (a push, a transcript), which githost doesn't end:
-- that would cut off every agent on the computer. When, where, and what became of what held it, in
-- words its owner may read, for the computer's page to say until it's removed. NULL: never found.
ALTER TABLE Runner ADD COLUMN keyFoundAt INTEGER;
ALTER TABLE Runner ADD COLUMN keyFoundWhere TEXT;
ALTER TABLE Runner ADD COLUMN keyFoundNote TEXT;
