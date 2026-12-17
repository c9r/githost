-- When the slot's unacked ring began waiting: set as it rings after one that was acked (or none),
-- and kept through later rings and lapsed leases until an ack. wake/judge's stall reads the oldest.
ALTER TABLE slots ADD COLUMN waiting_since INTEGER;
