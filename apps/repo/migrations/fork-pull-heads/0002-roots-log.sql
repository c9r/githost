-- The fork-pull-heads aspect, version 2: each change to a stored fork head, a root of reclaim's
-- (PullsSql.ROOTS), goes in the roots log (migrations/roots-log), as every other root table's do.
-- Reclaim folds the log into its roots rather than reading every root (packs/reclaim-ops.ts
-- syncRoots). roots-log.test.ts checks every root table logs.
CREATE TRIGGER fork_pull_heads_roots_in AFTER INSERT ON fork_pull_heads BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.held_oid WHERE new.held_oid IS NOT NULL;
END;
CREATE TRIGGER fork_pull_heads_roots_out AFTER DELETE ON fork_pull_heads BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.held_oid WHERE old.held_oid IS NOT NULL;
END;
CREATE TRIGGER fork_pull_heads_roots_moved AFTER UPDATE OF held_oid ON fork_pull_heads BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.held_oid WHERE new.held_oid IS NOT NULL AND old.held_oid IS NOT new.held_oid;
  INSERT INTO pack_roots_changed (oid) SELECT old.held_oid WHERE old.held_oid IS NOT NULL AND old.held_oid IS NOT new.held_oid;
END;
