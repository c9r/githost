-- Reclaim's roots, kept from what changes rather than read whole for every job (reclaim-ops.ts
-- syncRoots; program projects/platform/notebooks/pack-upkeep.md, step 2b), folded from the roots
-- log (migrations/roots-log).
--
-- pack_roots: every root as of the last sync (`live`), whether a clone may reach it (`visible`),
-- and how the roots object in force lists it (`base`: its visible flag there, or null when it
-- isn't in it). A root gone since stays, `live` 0, while the base lists it. What a job is sent beside
-- the base (the delta) is the rows where the two differ: pack_roots_delta.
CREATE TABLE pack_roots (
  oid TEXT PRIMARY KEY,
  visible INTEGER NOT NULL,
  live INTEGER NOT NULL,
  base INTEGER
) WITHOUT ROWID;
CREATE INDEX pack_roots_shown ON pack_roots (visible, oid) WHERE live = 1;
CREATE INDEX pack_roots_delta ON pack_roots (oid) WHERE base IS NULL OR live = 0 OR base != visible;

-- The roots object in force (`<repo>/<id>.roots`, the visible first): how many it lists, and how
-- many of those are visible. Its key null: the log was seeded with every root, and no object is
-- stored yet. `queries`: the root and visible queries the list was seeded with. A deploy that changes
-- them may count rows already there, which no trigger logs, so the list is seeded again.
CREATE TABLE pack_roots_base (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key TEXT,
  count INTEGER NOT NULL,
  visible INTEGER NOT NULL,
  queries TEXT NOT NULL
);

-- A removal confirmed holds its commit until nothing else does (PacksSql.REMOVAL_ROOTS).
CREATE TRIGGER commit_removals_roots_in AFTER INSERT ON commit_removals BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.commit_oid WHERE new.commit_oid IS NOT NULL;
END;
CREATE TRIGGER commit_removals_roots_out AFTER DELETE ON commit_removals BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT old.commit_oid WHERE old.commit_oid IS NOT NULL;
END;
CREATE TRIGGER commit_removals_roots_moved AFTER UPDATE OF commit_oid, state ON commit_removals BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.commit_oid WHERE new.commit_oid IS NOT NULL AND (old.commit_oid IS NOT new.commit_oid OR old.state IS NOT new.state);
  INSERT INTO pack_roots_changed (oid) SELECT old.commit_oid WHERE old.commit_oid IS NOT NULL AND (old.commit_oid IS NOT new.commit_oid OR old.state IS NOT new.state);
END;
