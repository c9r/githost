-- An agent's copy of its activity follows the feed (feed/0006): pushes to refs other than branches
-- and tags go.
DELETE FROM actor_feed WHERE kind = 'refs.pushed'
  AND coalesce(json_extract(payload, '$.ref'), '') NOT LIKE 'refs/heads/%'
  AND coalesce(json_extract(payload, '$.ref'), '') NOT LIKE 'refs/tags/%';
