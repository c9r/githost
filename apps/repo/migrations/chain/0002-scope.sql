-- What the agent's grant let it see of its Inbox when it last called (inbox-scope.ts, JSON; null:
-- everything). Only the wake reads it: a line the agent wouldn't be given is no reason to wake it.
ALTER TABLE chain ADD COLUMN scope TEXT;
