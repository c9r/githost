-- Watches that answer once (watches-once-ops.ts): a watch on one thing (`run/41`, `commit/<sha>`,
-- `issue/12`, `pull/7`) in place of paths. Its row is `watches`' own, so it's listed, removed and
-- purged as any watch, with no globs. why is the watcher's own words; expires_at is when they're told
-- it didn't happen. All three are null for a watch on paths.
ALTER TABLE watches ADD COLUMN thing TEXT;
ALTER TABLE watches ADD COLUMN why TEXT;
ALTER TABLE watches ADD COLUMN expires_at INTEGER;
-- Who waits on a thing, in the order they're told.
CREATE INDEX watches_thing ON watches (thing, account_id, watch_id) WHERE thing IS NOT NULL;
CREATE INDEX watches_expires ON watches (expires_at) WHERE expires_at IS NOT NULL;
-- Set while a watches/expire is queued: when it's due.
ALTER TABLE watches_marks ADD COLUMN expire_due INTEGER;
