-- Sub-issues in another repository of the same owner (GitHub's; issues-subs.ts "Across
-- repositories"). Each repository keeps its own end of such a link, and the link is there only
-- while the two ends agree: a write that crashes between them leaves one end, which names nothing,
-- and a removal at either end is complete at once (the other end is told, and drops its own).
-- Neither end keeps anything of the other issue but its repository's id and its number.
--
-- The sub-issue's end: its parent, in repository repo_id. An issue's parent is here
-- (issues.parent) or there, never both.
CREATE TABLE issue_parents_elsewhere (
  number INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  parent INTEGER NOT NULL,
  added_at INTEGER NOT NULL
);
-- The parent's end: a sub-issue in repository repo_id. `position` is in the same order as its
-- sub-issues here (issues.sub_position): one list, renumbered 1, 2, … on each change.
CREATE TABLE sub_issues_elsewhere (
  parent INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (parent, repo_id, number)
) WITHOUT ROWID;
