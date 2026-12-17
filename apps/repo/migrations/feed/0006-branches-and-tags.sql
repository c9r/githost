-- The feed carries moves of branches and tags only (replication-translate.ts feedRef): pushes to any
-- other ref (the landing queue and lock, refs/locks/*) were githost's machinery showing through
-- every feed. The rows from before go, in the same terms.
DELETE FROM feed_events WHERE kind = 'refs.pushed'
  AND coalesce(json_extract(payload, '$.ref'), '') NOT LIKE 'refs/heads/%'
  AND coalesce(json_extract(payload, '$.ref'), '') NOT LIKE 'refs/tags/%';
