-- The fact stores now keep each public repository's entry (packages/directory migrations/facts
-- 0004), which no repository version records: run the backfill again over a Tenant that has
-- written, and its next write rewrites every row with it.
UPDATE facts_state SET backfill_after = 0 WHERE store IS NOT NULL;
