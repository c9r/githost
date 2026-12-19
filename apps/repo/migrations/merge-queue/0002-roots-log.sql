-- The merge-queue aspect, version 2: each change to a value reclaim counts as a root (merge_queue_entries,
-- as its ROOTS queries select them) goes in the roots log (migrations/roots-log): the value before
-- and the value after, only where it changed, or each of the row's where what decides whether it
-- counts changed. Reclaim folds the log into its roots rather than reading every root, and a
-- rewrite's swap asks the log, not every root, whether one moved (packs/reclaim-ops.ts syncRoots).
-- Triggers, not the write paths, so no write leaves one out; with the table, so a migration or a
-- restore that rebuilds it makes them again here. roots-log.test.ts checks every root table logs.
CREATE TRIGGER merge_queue_entries_roots_in AFTER INSERT ON merge_queue_entries BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.head WHERE new.head IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT new.group_base WHERE new.group_base IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT new.group_head WHERE new.group_head IS NOT NULL;
END;
CREATE TRIGGER merge_queue_entries_roots_out AFTER DELETE ON merge_queue_entries BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.head WHERE old.head IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT old.group_base WHERE old.group_base IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT old.group_head WHERE old.group_head IS NOT NULL;
END;
CREATE TRIGGER merge_queue_entries_roots_moved AFTER UPDATE OF head, group_base, group_head ON merge_queue_entries BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.head WHERE new.head IS NOT NULL AND (old.head IS NOT new.head);
  INSERT INTO pack_roots_changed (oid) SELECT old.head WHERE old.head IS NOT NULL AND (old.head IS NOT new.head);
  INSERT INTO pack_roots_changed (oid) SELECT new.group_base WHERE new.group_base IS NOT NULL AND (old.group_base IS NOT new.group_base);
  INSERT INTO pack_roots_changed (oid) SELECT old.group_base WHERE old.group_base IS NOT NULL AND (old.group_base IS NOT new.group_base);
  INSERT INTO pack_roots_changed (oid) SELECT new.group_head WHERE new.group_head IS NOT NULL AND (old.group_head IS NOT new.group_head);
  INSERT INTO pack_roots_changed (oid) SELECT old.group_head WHERE old.group_head IS NOT NULL AND (old.group_head IS NOT new.group_head);
END;
