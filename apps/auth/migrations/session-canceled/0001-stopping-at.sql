-- When someone first asked the session to stop: only what's addressed to the agent after it starts it
-- again. Null for one nobody stopped, and for one stopped before this was kept.
ALTER TABLE Session ADD COLUMN stoppingAt INTEGER;
