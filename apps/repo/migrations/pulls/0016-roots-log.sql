-- The pulls aspect, version 16: each change to a value reclaim counts as a root (pulls,
-- as its ROOTS queries select them) goes in the roots log (migrations/roots-log): the value before
-- and the value after, only where it changed, or each of the row's where what decides whether it
-- counts changed. Reclaim folds the log into its roots rather than reading every root, and a
-- rewrite's swap asks the log, not every root, whether one moved (packs/reclaim-ops.ts syncRoots).
-- Triggers, not the write paths, so no write leaves one out; with the table, so a migration or a
-- restore that rebuilds it makes them again here. roots-log.test.ts checks every root table logs.
CREATE TRIGGER pulls_roots_in AFTER INSERT ON pulls BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.head_oid WHERE new.head_oid IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT new.base_oid WHERE new.base_oid IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT new.merged_oid WHERE new.merged_oid IS NOT NULL;
END;
CREATE TRIGGER pulls_roots_out AFTER DELETE ON pulls BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.head_oid WHERE old.head_oid IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT old.base_oid WHERE old.base_oid IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT old.merged_oid WHERE old.merged_oid IS NOT NULL;
END;
CREATE TRIGGER pulls_roots_moved AFTER UPDATE OF head_oid, base_oid, merged_oid, let_go_at, head_repo_id ON pulls BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.head_oid WHERE new.head_oid IS NOT NULL AND (old.head_oid IS NOT new.head_oid OR old.let_go_at IS NOT new.let_go_at OR old.head_repo_id IS NOT new.head_repo_id);
  INSERT INTO pack_roots_changed (oid) SELECT old.head_oid WHERE old.head_oid IS NOT NULL AND (old.head_oid IS NOT new.head_oid OR old.let_go_at IS NOT new.let_go_at OR old.head_repo_id IS NOT new.head_repo_id);
  INSERT INTO pack_roots_changed (oid) SELECT new.base_oid WHERE new.base_oid IS NOT NULL AND (old.base_oid IS NOT new.base_oid OR old.let_go_at IS NOT new.let_go_at OR old.head_repo_id IS NOT new.head_repo_id);
  INSERT INTO pack_roots_changed (oid) SELECT old.base_oid WHERE old.base_oid IS NOT NULL AND (old.base_oid IS NOT new.base_oid OR old.let_go_at IS NOT new.let_go_at OR old.head_repo_id IS NOT new.head_repo_id);
  INSERT INTO pack_roots_changed (oid) SELECT new.merged_oid WHERE new.merged_oid IS NOT NULL AND (old.merged_oid IS NOT new.merged_oid OR old.let_go_at IS NOT new.let_go_at OR old.head_repo_id IS NOT new.head_repo_id);
  INSERT INTO pack_roots_changed (oid) SELECT old.merged_oid WHERE old.merged_oid IS NOT NULL AND (old.merged_oid IS NOT new.merged_oid OR old.let_go_at IS NOT new.let_go_at OR old.head_repo_id IS NOT new.head_repo_id);
END;
