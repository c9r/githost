-- Inbox aspect "push" v4 (src/events/mutes.ts): a repository mute's target is the repository's
-- full name in lowercase, as every read now compares it. A mute set under another casing
-- (`acme/atlas` for `Acme/atlas`) matched nothing before; lowercasing makes it hold. Where two
-- casings of one repository were both muted, the earliest stays (muting again keeps the first time).
DELETE FROM mutes
WHERE kind = 'repo'
  AND EXISTS (
    SELECT 1 FROM mutes AS o
    WHERE o.kind = 'repo'
      AND lower(o.target) = lower(mutes.target)
      AND (o.created_at < mutes.created_at OR (o.created_at = mutes.created_at AND o.target < mutes.target))
  );
UPDATE mutes SET target = lower(target) WHERE kind = 'repo';
