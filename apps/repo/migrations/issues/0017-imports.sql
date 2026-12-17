-- Issues imported from issue files (piece 5 of ISSUES-DB.md; rev-auth's rules, 2026-12-16): which file
-- each came from, who imported it and when, and for every part credited to someone (its opening, a
-- comment, a timeline event) the commit it came from, the identity that commit names, and how githost
-- credited it: `push` when the commit's verified pusher is the account its author names, else `ghost`
-- (account 0), the identity kept as written. An imported number keeps its row in issue_numbers with
-- kind 'issue' and the file's path, so the record never numbers that path again.
CREATE TABLE issue_imports (
  number INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  by_id INTEGER NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE issue_import_credits (
  -- issue/<n>, comment/<id> or event/<id>.
  part TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  sha TEXT,
  source TEXT NOT NULL,
  credit TEXT NOT NULL CHECK (credit IN ('push', 'ghost'))
);
CREATE INDEX issue_import_credits_number ON issue_import_credits (number);
