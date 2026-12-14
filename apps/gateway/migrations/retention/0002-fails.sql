-- How many times in a row each pass has failed (src/retention.ts retain): its next try backs off,
-- doubling from a minute up to an hour, so a dependency that is down (an engine, a binding) isn't
-- woken every minute. Reset by the pass's first success.
ALTER TABLE _retention ADD COLUMN fails INTEGER NOT NULL DEFAULT 0;
