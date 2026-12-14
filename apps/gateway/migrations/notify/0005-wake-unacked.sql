-- Inbox aspect "notify" v5 (src/events/wake.ts checkWake): a wake is judged on what waits
-- unacknowledged, and said again with backoff while nothing takes. `login`: the agent's, left by
-- its last take, for the alarm's pass; `tries`: wakes said since that take; `said`: the causes
-- they named (JSON keys), so a new cause may wake sooner. `held` (v4) is no longer read.
ALTER TABLE wake ADD COLUMN login TEXT;
ALTER TABLE wake ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wake ADD COLUMN said TEXT;
