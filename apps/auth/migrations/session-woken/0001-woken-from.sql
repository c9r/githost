-- The comment, review or line comment that last woke it (lib's Inbound.WakeFrom, as JSON), set with
-- wokenBy: null when what woke it wasn't one (a wake by hand, a message, githost itself).
ALTER TABLE Session ADD COLUMN wokenFrom TEXT;
