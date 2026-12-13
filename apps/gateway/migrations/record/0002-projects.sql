-- Projects as directories (src/repo/record.ts, docs/API.md "Record"): every directory holding a
-- `status:` or `plan:` file name is a project, the root's path being ''. Derived, like the summary:
-- not exported (repo/export.ts NOT_EXPORTED), replaced whole by each compute.

-- One row per project. `parent` is the nearest project above ('' for a top project, NULL for the
-- root itself), so a page's sub-projects are `WHERE parent = ?`, skipping plain directories.
-- Everything below a project p is a range on the key: path > p || '/' AND path < p || '0'
-- ('0' follows '/'). `body` is the project as the API gives it (record.ts Project); `doc` its
-- status document (≤ 16 KiB), for its own page only.
CREATE TABLE record_projects (
  path TEXT PRIMARY KEY,
  parent TEXT,
  last_at INTEGER,
  body TEXT NOT NULL,
  doc TEXT
);
CREATE INDEX record_projects_parent ON record_projects (parent, last_at);

-- The newest non-merge commits attributed to each project (the deepest project holding a changed
-- path), on the default branch or any other, at most 20 a project; `body` names the branch. A
-- roll-up (a project and everything below it) is the same range on `project`, newest first.
CREATE TABLE record_activity (
  project TEXT NOT NULL,
  sha TEXT NOT NULL,
  at INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (project, sha)
);
CREATE INDEX record_activity_at ON record_activity (project, at);
