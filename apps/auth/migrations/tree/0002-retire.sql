-- A retirement's hand-back (POST /retire): the children move up to this agent's creator, then the
-- repositories it owns go to its owner. retirePhase is NULL when none runs, else 'children' (TreeChild
-- past retireAfter is still to move) or 'repos' (its owner's Tenant, from reposCursor; NULL: the
-- first page). moved and handed count what's done.
ALTER TABLE TreeState ADD COLUMN retirePhase TEXT CHECK (retirePhase IN ('children', 'repos'));
ALTER TABLE TreeState ADD COLUMN retireAfter INTEGER NOT NULL DEFAULT 0;
ALTER TABLE TreeState ADD COLUMN reposCursor TEXT;
ALTER TABLE TreeState ADD COLUMN moved INTEGER NOT NULL DEFAULT 0;
ALTER TABLE TreeState ADD COLUMN handed INTEGER NOT NULL DEFAULT 0;
