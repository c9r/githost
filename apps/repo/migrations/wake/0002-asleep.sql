-- 1 from the session's going to sleep (auth's /asleep) until the agent next listens: what settles
-- meanwhile is judged at once, with no wait for a listen between polls. took_at is now when the agent
-- first listened (or slept), and is no longer moved by each listen and close.
ALTER TABLE wake ADD COLUMN asleep INTEGER NOT NULL DEFAULT 0;
