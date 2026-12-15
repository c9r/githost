-- Inbox aspect "notify" v6 (src/events/slots.ts deliverSlot, src/events/wake.ts waiting): how the
-- commenter asked that a mentioned agent hear what's pending in this slot (src/issues/reach.ts):
-- 'now' (interrupt or wake), 'send' (at its next pause; never wakes it), NULL (no choice: the
-- default for the agent's state). Folding: 'now' wins, then no choice; 'send' only when every
-- line pending since the slot was last clear asked for it. No backfill: older slots are NULL.
ALTER TABLE slots ADD COLUMN reach TEXT;
