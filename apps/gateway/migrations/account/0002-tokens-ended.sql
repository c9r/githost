-- Revoked or expired personal access tokens are deleted 90 days after they ended (docs/RETENTION.md):
-- when they ended is the earlier of revoked_at and expires_at. The alarm's pass reads them oldest
-- first through this index, a page at a time. Sessions (kind 's') go as new ones are made.
CREATE INDEX IF NOT EXISTS tokens_ended ON tokens(min(coalesce(revoked_at, expires_at), coalesce(expires_at, revoked_at))) WHERE kind = 'p';
