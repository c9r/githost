-- Provenance (docs/api/provenance.md): beside who first pushed each commit, the account it acted for,
-- and why: the session stored with it (write-once), how it came (push, api, rebase, squash) and, for a
-- server rebase, the commit it was rewritten from.
ALTER TABLE commit_pushes ADD COLUMN owner_id INTEGER;
ALTER TABLE commit_pushes ADD COLUMN session TEXT;
ALTER TABLE commit_pushes ADD COLUMN session_via TEXT;
ALTER TABLE commit_pushes ADD COLUMN origin TEXT;
