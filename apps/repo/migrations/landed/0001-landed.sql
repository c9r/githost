-- What landed, by what it was for (src/tenant/landed): a row per outcome, its landings counted in
-- quarter hours, kept nine days after its last one. An outcome is the issue the pull request closes,
-- else the pull request; pushes straight to the default branch are one outcome a repository.
CREATE TABLE landed (
  repo_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull', 'push')),
  -- The issue's or the pull request's; 0 for pushes.
  number INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  -- The pull request that landed last; NULL for pushes.
  pull INTEGER,
  -- JSON {"<quarter hour since 1970>": landings}.
  quarters TEXT NOT NULL,
  PRIMARY KEY (repo_id, kind, number)
) WITHOUT ROWID;
CREATE INDEX landed_newest ON landed (last_at);
-- Every landing of a repository, in the same quarter hours: a reader's total adds up the
-- repositories they read.
CREATE TABLE landed_repos (
  repo_id INTEGER PRIMARY KEY,
  last_at INTEGER NOT NULL,
  quarters TEXT NOT NULL
);

-- What landed in the nine days before this, from the feed, so the first read isn't an empty week. The
-- feed doesn't say which issue a pull request closed: each of those is its own outcome.
INSERT INTO landed (repo_id, kind, number, last_at, pull, quarters)
  SELECT e.repo_id, 'pull', CAST(e.subject_id AS INTEGER), MAX(e.at), CAST(e.subject_id AS INTEGER),
    json_object(CAST(MAX(e.at) / 900000 AS TEXT), 1)
  FROM feed_events e JOIN repos r ON r.repo_id = e.repo_id
  WHERE e.kind = 'pulls.merged' AND CAST(e.subject_id AS INTEGER) > 0
    AND e.at > unixepoch() * 1000 - 777600000
    AND json_extract(e.payload, '$.baseRef') = 'refs/heads/' || r.default_branch
  GROUP BY e.repo_id, CAST(e.subject_id AS INTEGER);
INSERT INTO landed (repo_id, kind, number, last_at, pull, quarters)
  SELECT repo_id, 'push', 0, MAX(last_at), NULL, json_group_object(CAST(q AS TEXT), n)
  FROM (
    SELECT e.repo_id, e.at / 900000 AS q, COUNT(*) AS n, MAX(e.at) AS last_at
    FROM feed_events e JOIN repos r ON r.repo_id = e.repo_id
    WHERE e.kind = 'refs.pushed' AND e.at > unixepoch() * 1000 - 777600000
      AND json_extract(e.payload, '$.ref') = 'refs/heads/' || r.default_branch
      AND json_extract(e.payload, '$.reason') = 'push'
      AND json_extract(e.payload, '$.old') <> '0000000000000000000000000000000000000000'
      AND json_extract(e.payload, '$.new') <> '0000000000000000000000000000000000000000'
    GROUP BY e.repo_id, q
  )
  GROUP BY repo_id;
INSERT INTO landed_repos (repo_id, last_at, quarters)
  SELECT repo_id, MAX(last_at), json_group_object(q, n)
  FROM (
    SELECT l.repo_id, j.key AS q, SUM(j.value) AS n, MAX(l.last_at) AS last_at
    FROM landed l, json_each(l.quarters) j
    GROUP BY l.repo_id, j.key
  )
  GROUP BY repo_id;
