-- Who an issue or pull request involves, by role, for search's qualifiers (assignee:,
-- review-requested:, mentions:, commenter:, involves:, no:assignee) as indexed lookups. `roles` is a
-- bitmask: 1 assigned, 2 asked to review (an account; a team request isn't one), 4 mentioned,
-- 8 commented. Each upsert replaces the first two (the entry's whole lists, at most the Repo's caps);
-- the last two only grow, each event adding its own (its mentions, at most 50, and a comment's
-- author), so a long thread's every commenter and mention is held, never capped. A row goes when
-- its roles reach 0, or with its entry.
CREATE TABLE review_people (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  roles INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number, account_id)
) WITHOUT ROWID;
CREATE INDEX review_people_account ON review_people (account_id, repo_id, number);
-- `involved` held the assignees until now.
INSERT INTO review_people (repo_id, number, account_id, roles)
  SELECT r.repo_id, r.number, j.value, 1 FROM reviews r, json_each(r.involved) j
  WHERE true ON CONFLICT DO NOTHING;
