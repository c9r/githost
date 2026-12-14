-- Account aspect "sessions" v2: a running session notify says isn't taking its deliveries (no
-- take for a minute with one waiting): its plugin died or never loaded. Shown as the compact
-- state `unheard` until the session next moves.
ALTER TABLE sessions ADD COLUMN unheard_at INTEGER;
