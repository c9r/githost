-- Inbox aspect "notify" v2 (src/events/slots.ts): how many times each slot has rung. The token a
-- ring is delivered at (`fired`) begins with it, so a subject that comes back to a state the agent
-- was told of before is still a new delivery, with a new id (notify-plugin's dedupe by id).
ALTER TABLE slots ADD COLUMN rings INTEGER NOT NULL DEFAULT 0;
