-- Sub-issues (idb-fields, 2026-12-16), GitHub's: an issue's parent, and its place among its parent's
-- sub-issues. parent: the parent's number in this repository, null for none (a pull request is
-- never one, nor has one). sub_position: its order among its siblings, 1 first, renumbered on each
-- move (a parent has at most Issues.MAX_SUB_ISSUES, so that's bounded).
ALTER TABLE issues ADD COLUMN parent INTEGER;
ALTER TABLE issues ADD COLUMN sub_position INTEGER;
CREATE INDEX issues_parent ON issues (parent, sub_position) WHERE parent IS NOT NULL;
