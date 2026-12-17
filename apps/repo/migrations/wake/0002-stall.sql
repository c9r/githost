-- The stall said to auth: when the waiting it named began (stall_since), null when none is said, and
-- the senders it named (stall_senders, JSON ActorRefs), who hear when it's over; and when the session
-- last went to sleep (awake_from): a wait counts toward a stall only from then, as before it there
-- was no session to take it in.
ALTER TABLE wake ADD COLUMN stall_since INTEGER;
ALTER TABLE wake ADD COLUMN stall_senders TEXT NOT NULL DEFAULT '[]';
ALTER TABLE wake ADD COLUMN awake_from INTEGER;
