-- The runner's ended/* branches, where it keeps a stopped session's unpushed work, are its machinery,
-- not work a person reads: out of the feed, as feed/0006 took refs/land/*.
DELETE FROM feed_events WHERE kind = 'refs.pushed'
  AND coalesce(json_extract(payload, '$.ref'), '') LIKE 'refs/heads/ended/%';
