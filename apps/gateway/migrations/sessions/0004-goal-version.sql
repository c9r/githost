-- Account aspect "sessions" v4: how many times a live session's goal was set anew (0 at start), so a
-- reader can tell two changes in one second apart (goal_set_at is in whole seconds).
ALTER TABLE sessions ADD COLUMN goal_version INTEGER NOT NULL DEFAULT 0;
-- Who asked it to end (stop, renew, retire): NULL when the runner ended it on its own.
ALTER TABLE sessions ADD COLUMN ended_by TEXT;
