-- Tenant aspect "tenant" v11: the event seq each repository's visibility and name were last set
-- by. Queue deliveries arrive in any order (concurrent batches, retries, a change of EVENT_SHARDS),
-- so a late `publicized` must not undo a newer `privatized`, nor a late event put back an old name.
-- 0 for rows from before: the next event sets them.
ALTER TABLE repos ADD COLUMN vis_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repos ADD COLUMN name_seq INTEGER NOT NULL DEFAULT 0;
