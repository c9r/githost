-- The Tenant's search facts (program projects/platform/notebooks/search-ranking.md): its public
-- repositories' rows in a fact store, written by its own queue. facts_out holds the repositories
-- whose facts changed since they were last written, each with the version (its Repo stream's epoch
-- and seq) it changed at; a write clears only what it wrote, so a newer change waits for the next.
-- rewrite marks a row to be dropped and written afresh at the same version: its owner's login
-- changed, which no repository version records, so an update gated on state_v would skip it.
CREATE TABLE facts_out (
  repo_id INTEGER PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL,
  rewrite INTEGER NOT NULL DEFAULT 0 CHECK (rewrite IN (0, 1))
) STRICT;

-- Which fact store this Tenant writes, recorded at its first write and kept (it never moves on its
-- own); whether a facts/write is queued; and the backfill's cursor over its repositories (NULL when
-- none runs), which the first write starts so repositories from before the writer get rows.
CREATE TABLE facts_state (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  store INTEGER,
  queued INTEGER NOT NULL DEFAULT 0,
  backfill_after INTEGER
) STRICT;
INSERT INTO facts_state (id) VALUES (1);
