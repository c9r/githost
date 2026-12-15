-- How the pending change asks to be heard (a comment's reach): 'now', 'send' (at the agent's next
-- pause; it never wakes it), or null for no choice. askers: whose 'now' is pending (JSON ids, ≤ 5),
-- kept only where the agent can write the repository too, so each of them may wake it.
ALTER TABLE slots ADD COLUMN reach TEXT;
ALTER TABLE slots ADD COLUMN askers TEXT NOT NULL DEFAULT '[]';
