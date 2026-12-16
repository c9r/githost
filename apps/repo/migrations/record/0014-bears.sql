-- Decisions that bear on other repositories (record-bears.ts). A decided decision file whose words
-- link another repository, or whose `about:` names one, is carried there, so the issues of that
-- repository show it to whoever reads them, beside the repository's own decisions.

-- At the decision's repository: the decision paths a pass changed, waiting for the next step.
CREATE TABLE record_bears_pending (
  path TEXT PRIMARY KEY
);

-- What each repository was last given of a decision (JSON, record-bears.ts Bearing).
CREATE TABLE record_bears_told (
  path TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  row TEXT NOT NULL,
  PRIMARY KEY (path, repo_id)
);

-- What's still to be sent: the newest of each (path, repository), `row` null to take it back.
CREATE TABLE record_bears_out (
  path TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  v INTEGER NOT NULL,
  row TEXT,
  PRIMARY KEY (path, repo_id)
);

-- At the repository a decision bears on: each one carried here, by where it lives. A repository's
-- own decided decisions are kept here too, so an issue reads one list. `v` orders the
-- source's sends; a row taken back keeps its `v` with `row` null, so an older send can't restore it.
CREATE TABLE record_bearing (
  source_repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  v INTEGER NOT NULL,
  row TEXT,
  decided_at INTEGER,
  PRIMARY KEY (source_repo_id, path)
);
CREATE INDEX record_bearing_newest ON record_bearing (decided_at DESC) WHERE row IS NOT NULL;

-- The issues here each one names (`#n`, `owner/name#n`, an issue's URL): an issue shows those that
-- name it first, however old.
CREATE TABLE record_bearing_issue (
  number INTEGER NOT NULL,
  source_repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (number, source_repo_id, path)
);
