-- The tree mirror (src/treemirror.ts): the default branch's directories as rows, so a
-- server-side commit (Repo.commitFiles) rebuilds the trees on its paths with no engine call.
-- Derived: none of it is exported (repo/export.ts NOT_EXPORTED); the alarm rebuilds it.

-- One row per entry of each directory at `built_from` ("" is the root).
CREATE TABLE tree_rows (
  dir TEXT NOT NULL,
  name TEXT NOT NULL,
  mode INTEGER NOT NULL,
  oid TEXT NOT NULL,
  PRIMARY KEY (dir, name)
);

-- A large directory's tree, as git encodes it, so a commit splices one entry instead of reading
-- and encoding every row. Always the tree tree_rows describes; dropped when the alarm rewrites
-- the directory's rows.
CREATE TABLE tree_bytes (
  dir TEXT PRIMARY KEY,
  data BLOB NOT NULL
);

-- k = 'ref': the branch mirrored; 'built_from': the commit the rows describe (absent while
-- incomplete); 'target' and 'next': the alarm's rebuild in progress, a page at a time.
CREATE TABLE tree_state (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
