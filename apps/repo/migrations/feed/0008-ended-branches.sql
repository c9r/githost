-- The runner's ended/* branches, where it keeps a stopped session's unpushed work, are its machinery,
-- not work a person reads (design-head, 2026-12-17): out of the feed, as feed/0006 took refs/land/*.
DELETE FROM feed_events WHERE kind = 'refs.pushed'
  AND coalesce(json_extract(payload, '$.ref'), '') LIKE 'refs/heads/ended/%';
