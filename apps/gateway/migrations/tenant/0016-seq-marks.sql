-- Tenant aspect "tenant" v16: a seq_early row is either an event applied above the gap-free prefix
-- (mark 0) or a seq notify has seen that the index hasn't applied (mark 1, from readersOf). The
-- prefix moves only over applied rows; a mark only ages, so a lost last event resyncs
-- (src/tenant.ts advance).
ALTER TABLE seq_early ADD COLUMN mark INTEGER NOT NULL DEFAULT 0;
