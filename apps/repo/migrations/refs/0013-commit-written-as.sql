-- What a commit githost wrote for someone is, beside who brought it in, for whoever reads the commit
-- later (the record pass raises issue events from it, one commit at a time). `written_as` 'issue': an
-- issue or a comment, which starts no push workflow and no `pushed` hook.
ALTER TABLE commit_pushes ADD COLUMN written_as TEXT CHECK (written_as IN ('issue'));
