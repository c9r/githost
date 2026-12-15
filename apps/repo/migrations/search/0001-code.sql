-- The search aspect, version 1: the code index of the default branch (the gateway's
-- migrations/search/0001-repo.sql, its code half). One row.
--
-- `indexed`: the commit the segments index, null before the first build. `segments`: a JSON array
-- of {key, docs, bytes}, at most 8 (search.rs MAX_SEGMENTS, merged geometrically), each an R2
-- object `search/<repo>/<name>.seg`. Superseded segments go to pack_garbage, which packs/collect
-- deletes after its grace, so a query already reading them finishes.
-- Whether a build is wanted is pack_work's `index` mark, beside repack's and reclaim's (one pack job
-- at a time). `asked_at`: when a query last asked for a build, so a busy page asks at most once per
-- SEARCH_ASK_MS.
CREATE TABLE code_index (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  indexed TEXT,
  segments TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER,
  stats TEXT,
  asked_at INTEGER
);
