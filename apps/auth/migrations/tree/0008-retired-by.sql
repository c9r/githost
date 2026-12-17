-- Who retired this agent, by login as it was then: its page says so after it's gone, the way a stop
-- names who stopped it. NULL while it isn't retired, or when auth retired it for nobody.
ALTER TABLE TreeState ADD COLUMN retiredBy TEXT;
