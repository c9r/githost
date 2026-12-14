-- Inbox aspect "inbox" v9 (src/events/inbox.ts): a watch's copy is keyed by the repository's full
-- name in lowercase, as every read now compares it. A watch put under another casing
-- (`acme/atlas` for `Acme/atlas`) never took a ring's last_rang_at, and a DELETE under a third
-- casing left it listed. Where two casings of one watch were both kept, the latest put stays,
-- with the latest ring of either.
UPDATE watches SET last_rang_at = (
  SELECT max(o.last_rang_at) FROM watches AS o
  WHERE lower(o.repo_name) = lower(watches.repo_name) AND o.id = watches.id
);
DELETE FROM watches
WHERE EXISTS (
  SELECT 1 FROM watches AS o
  WHERE lower(o.repo_name) = lower(watches.repo_name)
    AND o.id = watches.id
    AND (o.updated_at > watches.updated_at OR (o.updated_at = watches.updated_at AND o.rowid < watches.rowid))
);
UPDATE watches SET repo_name = lower(repo_name);
