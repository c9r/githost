-- The releases aspect, version 4: each change to a value reclaim counts as a root (releases,
-- as its ROOTS queries select them) goes in the roots log (migrations/roots-log): the value before
-- and the value after, only where it changed, or each of the row's where what decides whether it
-- counts changed. Reclaim folds the log into its roots rather than reading every root, and a
-- rewrite's swap asks the log, not every root, whether one moved (packs/reclaim-ops.ts syncRoots).
-- Triggers, not the write paths, so no write leaves one out; with the table, so a migration or a
-- restore that rebuilds it makes them again here. roots-log.test.ts checks every root table logs.
CREATE TRIGGER releases_roots_in AFTER INSERT ON releases BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.target WHERE new.target IS NOT NULL;
END;
CREATE TRIGGER releases_roots_out AFTER DELETE ON releases BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.target WHERE old.target IS NOT NULL;
END;
CREATE TRIGGER releases_roots_moved AFTER UPDATE OF target, draft ON releases BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.target WHERE new.target IS NOT NULL AND (old.target IS NOT new.target OR old.draft IS NOT new.draft);
  INSERT INTO pack_roots_changed (oid) SELECT old.target WHERE old.target IS NOT NULL AND (old.target IS NOT new.target OR old.draft IS NOT new.draft);
END;
