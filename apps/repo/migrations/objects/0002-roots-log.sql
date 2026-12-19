-- The objects aspect, version 2: each change to a value reclaim counts as a root (made_objects,
-- as its ROOTS queries select them) goes in the roots log (migrations/roots-log): the value before
-- and the value after, only where it changed, or each of the row's where what decides whether it
-- counts changed. Reclaim folds the log into its roots rather than reading every root, and a
-- rewrite's swap asks the log, not every root, whether one moved (packs/reclaim-ops.ts syncRoots).
-- Triggers, not the write paths, so no write leaves one out; with the table, so a migration or a
-- restore that rebuilds it makes them again here. roots-log.test.ts checks every root table logs.
CREATE TRIGGER made_objects_roots_in AFTER INSERT ON made_objects BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.oid WHERE new.oid IS NOT NULL;
END;
CREATE TRIGGER made_objects_roots_out AFTER DELETE ON made_objects BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.oid WHERE old.oid IS NOT NULL;
END;
CREATE TRIGGER made_objects_roots_moved AFTER UPDATE OF oid ON made_objects BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.oid WHERE new.oid IS NOT NULL AND (old.oid IS NOT new.oid);
  INSERT INTO pack_roots_changed (oid) SELECT old.oid WHERE old.oid IS NOT NULL AND (old.oid IS NOT new.oid);
END;
