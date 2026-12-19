-- The refs aspect, version 19: each change to a value reclaim counts as a root (refs, kept_tips,
-- as its ROOTS queries select them) goes in the roots log (migrations/roots-log): the value before
-- and the value after, only where it changed, or each of the row's where what decides whether it
-- counts changed. Reclaim folds the log into its roots rather than reading every root, and a
-- rewrite's swap asks the log, not every root, whether one moved (packs/reclaim-ops.ts syncRoots).
-- Triggers, not the write paths, so no write leaves one out; with the table, so a migration or a
-- restore that rebuilds it makes them again here. roots-log.test.ts checks every root table logs.
CREATE TRIGGER refs_roots_in AFTER INSERT ON refs BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.oid WHERE new.oid IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT new.peeled WHERE new.peeled IS NOT NULL;
END;
CREATE TRIGGER refs_roots_out AFTER DELETE ON refs BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.oid WHERE old.oid IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT old.peeled WHERE old.peeled IS NOT NULL;
END;
CREATE TRIGGER refs_roots_moved AFTER UPDATE OF oid, peeled, name ON refs BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.oid WHERE new.oid IS NOT NULL AND (old.oid IS NOT new.oid OR old.name IS NOT new.name);
  INSERT INTO pack_roots_changed (oid) SELECT old.oid WHERE old.oid IS NOT NULL AND (old.oid IS NOT new.oid OR old.name IS NOT new.name);
  INSERT INTO pack_roots_changed (oid) SELECT new.peeled WHERE new.peeled IS NOT NULL AND (old.peeled IS NOT new.peeled OR old.name IS NOT new.name);
  INSERT INTO pack_roots_changed (oid) SELECT old.peeled WHERE old.peeled IS NOT NULL AND (old.peeled IS NOT new.peeled OR old.name IS NOT new.name);
END;
CREATE TRIGGER kept_tips_roots_in AFTER INSERT ON kept_tips BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.oid WHERE new.oid IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT new.peeled WHERE new.peeled IS NOT NULL;
END;
CREATE TRIGGER kept_tips_roots_out AFTER DELETE ON kept_tips BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.oid WHERE old.oid IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT old.peeled WHERE old.peeled IS NOT NULL;
END;
CREATE TRIGGER kept_tips_roots_moved AFTER UPDATE OF oid, peeled ON kept_tips BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.oid WHERE new.oid IS NOT NULL AND (old.oid IS NOT new.oid);
  INSERT INTO pack_roots_changed (oid) SELECT old.oid WHERE old.oid IS NOT NULL AND (old.oid IS NOT new.oid);
  INSERT INTO pack_roots_changed (oid) SELECT new.peeled WHERE new.peeled IS NOT NULL AND (old.peeled IS NOT new.peeled);
  INSERT INTO pack_roots_changed (oid) SELECT old.peeled WHERE old.peeled IS NOT NULL AND (old.peeled IS NOT new.peeled);
END;
