-- Who assigned each assignee of an issue file: the pusher of the commit that added the name
-- (provenance's commit_pushes), else that commit's author. Kept as a diff pass applies the commit, so
-- a close or reopen can tell whoever gave the assignee the work (record-ops tellsOf). A rebuild
-- knows no commit per name and writes none; an assignee without a row falls back to the filer.
CREATE TABLE record_assigned (
  path TEXT NOT NULL,
  assignee TEXT NOT NULL,
  assigned_by INTEGER NOT NULL,
  -- Their act (acts); 0 for a commit's author line, which anyone can write.
  act INTEGER NOT NULL,
  PRIMARY KEY (path, assignee)
) WITHOUT ROWID;
