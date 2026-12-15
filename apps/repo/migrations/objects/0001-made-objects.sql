-- The objects aspect: git objects made one at a time through GitHub's git database API (POST
-- git/blobs, trees, commits, tags) that nothing else keeps yet. Each row is a root for the packs'
-- rewrite (MADE_KEPT_MS) until a ref lands on it, or an object that names it takes its row over.
CREATE TABLE made_objects (
  oid TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  -- What making it stored, with what it took over from the objects it names.
  objects INTEGER NOT NULL,
  bytes INTEGER NOT NULL
);
CREATE INDEX made_objects_at ON made_objects (at);

-- When the expiry pass next has work: one row while an objects/expire message is queued.
CREATE TABLE made_expiry (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER NOT NULL
);
