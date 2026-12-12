-- Inbox aspect "inbox" v6 (V2-3, program agents-tree.md "Later mentions resolve upward"): a thread
-- whose latest notification is a mention of a retired agent, delivered to this principal as its
-- nearest active ancestor, names that agent (events/notify.ts). NULL otherwise.
ALTER TABLE threads ADD COLUMN retired_mention TEXT;
