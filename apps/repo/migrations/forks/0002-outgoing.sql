-- The bases that have pulls from this repository's branches (forks.md, "Synchronize"): one row per
-- (branch, base), written by the base's loan when it opens a pull from the branch, dropped when a
-- synchronize finds no open pull there any longer. A push to the branch tells each.
CREATE TABLE fork_outgoing (
  head_ref TEXT NOT NULL,
  base_repo_id INTEGER NOT NULL,
  PRIMARY KEY (head_ref, base_repo_id)
) WITHOUT ROWID;
