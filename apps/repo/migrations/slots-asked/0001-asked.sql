-- On an agent's Inbox: the newest thing a person, or an agent above it, addressed to it on this
-- subject, as {"by", "at"} (wake-ops.ts): what may wake it after its session was canceled. Null when
-- none has.
ALTER TABLE slots ADD COLUMN asked TEXT;
