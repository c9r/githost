-- An agent's copy of its activity follows the feed (feed/0008): the runner's ended/* branches go.
DELETE FROM actor_feed WHERE kind = 'refs.pushed'
  AND coalesce(json_extract(payload, '$.ref'), '') LIKE 'refs/heads/ended/%';
