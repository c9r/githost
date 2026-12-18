-- What a session is doing, as its plugin last said, or as its last call to Claude shows: since when,
-- by its own clock when (a late report changes nothing a newer one said), and when githost heard it.
ALTER TABLE Session ADD COLUMN activity TEXT CHECK (activity IN ('working', 'idle'));
ALTER TABLE Session ADD COLUMN activitySince INTEGER;
ALTER TABLE Session ADD COLUMN activityAt INTEGER;
-- 1: its calls to Claude pass githost's own door, which counts what each cost. Its plugin's reports
-- then say only what it's doing. 0: it runs on a computer or on a person's own sign-in, and its
-- plugin's reports are what it spent.
ALTER TABLE Session ADD COLUMN metered INTEGER NOT NULL DEFAULT 0 CHECK (metered IN (0, 1));
