-- The decisions aspect, version 3: each change to a value reclaim counts as a root (decisions,
-- as its ROOTS queries select them) goes in the roots log (migrations/roots-log): the value before
-- and the value after, only where it changed, or each of the row's where what decides whether it
-- counts changed. Reclaim folds the log into its roots rather than reading every root, and a
-- rewrite's swap asks the log, not every root, whether one moved (packs/reclaim-ops.ts syncRoots).
-- Triggers, not the write paths, so no write leaves one out; with the table, so a migration or a
-- restore that rebuilds it makes them again here. roots-log.test.ts checks every root table logs.
CREATE TRIGGER decisions_roots_in AFTER INSERT ON decisions BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.head WHERE new.head IS NOT NULL;
END;
CREATE TRIGGER decisions_roots_out AFTER DELETE ON decisions BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.head WHERE old.head IS NOT NULL;
END;
CREATE TRIGGER decisions_roots_moved AFTER UPDATE OF head, state ON decisions BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.head WHERE new.head IS NOT NULL AND (old.head IS NOT new.head OR old.state IS NOT new.state);
  INSERT INTO pack_roots_changed (oid) SELECT old.head WHERE old.head IS NOT NULL AND (old.head IS NOT new.head OR old.state IS NOT new.state);
END;
