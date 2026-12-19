-- The other repositories a status's words name that are given a copy of it (said/), by id: a JSON list.
-- The issue's own, issue_repo_id, isn't in it. Written when it's said, before any copy is sent, so a
-- removal reaches each. One said before this went to its issue's repository alone.
ALTER TABLE status ADD COLUMN copies TEXT NOT NULL DEFAULT '[]';
