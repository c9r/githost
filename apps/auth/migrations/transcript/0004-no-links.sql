-- A whole transcript has no download link: anyone holding the key read it, signed out, and losing
-- access didn't end it. A transcript is read only by its agent, its person owner and its chain,
-- checked as they ask (transcript-ops.ts requireReader).
-- carried: nothing, on purpose. The columns held each whole transcript's download-link key hash
-- (SHA-256) and its expiry; every such link is revoked by this change, so none is kept.
ALTER TABLE TranscriptWhole DROP COLUMN linkHash;
ALTER TABLE TranscriptWhole DROP COLUMN linkUntil;
