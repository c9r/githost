-- Dependencies with an issue in another repository (GitHub's; issues-deps-away.ts). Each repository
-- keeps its own end: `number` here is blocked by (`side` 'blocked_by') or blocks ('blocking') issue
-- `other` of repository `repo_id`. `open` is whether that one is open, as its repository last said
-- (it tells this one on each close and reopen), so this issue's counts (issues.blocked_by_open, …)
-- hold it as they hold a link here, and "Blocked" reads the same for every reader. `other_owner`: the
-- other issue's repository is another owner's, so this end stops when this repository turns private
-- (access-set: a public issue's Blocked mustn't broadcast a private repository's state). Ids and
-- open or closed only, nothing else of the other issue.
CREATE TABLE issue_dependencies_elsewhere (
  number INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('blocked_by', 'blocking')),
  repo_id INTEGER NOT NULL,
  other INTEGER NOT NULL,
  open INTEGER NOT NULL,
  other_owner INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (number, side, repo_id, other)
) WITHOUT ROWID;
CREATE INDEX issue_dependencies_elsewhere_other_owner ON issue_dependencies_elsewhere (other_owner)
  WHERE other_owner = 1;
