-- What was already asked of a person when asks came (slots/asks.ts kindOf, read off the same facets), so
-- Home doesn't start empty. A person's own review left no mark on the request before, so a request
-- stands here only when nobody has reviewed since: it may leave one out, and never offers one that's
-- answered. Who asked, and their words, aren't known. An agent has none.
UPDATE slots SET ask_at = at, ask = CASE
  WHEN json_extract(now_facets, '$.state[0]') IN ('closed', 'merged') THEN NULL
  WHEN json_extract(now_facets, '$.review[0]') = '1'
    AND json_extract(now_facets, '$.review[1]') > max(
      ifnull(json_extract(now_facets, '$.approved[1]'), 0),
      ifnull(json_extract(now_facets, '$.changes[1]'), 0),
      ifnull(json_extract(now_facets, '$.reviewed[1]'), 0)
    ) THEN 'review'
  WHEN json_extract(subject, '$.type') = 'KeyAsk' THEN
    CASE WHEN json_extract(now_facets, '$.event[0]') IS NOT json_extract(seen_facets, '$.event[0]') THEN 'key' END
  WHEN json_extract(now_facets, '$.assigned[0]') = '1' THEN 'assigned'
  WHEN json_extract(now_facets, '$.mention[0]') IS NOT json_extract(seen_facets, '$.mention[0]') THEN 'mention'
END
WHERE repo_id IS NOT NULL AND ask IS NULL
  AND EXISTS (SELECT 1 FROM inbox WHERE account_id < 1099511627776);
