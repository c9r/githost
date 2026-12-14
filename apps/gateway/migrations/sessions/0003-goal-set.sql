-- Account aspect "sessions" v3: a live session's goal changed (PATCH …/sessions/:id): when, and
-- by whom. NULL: the goal it started with (started_at, started_by).
ALTER TABLE sessions ADD COLUMN goal_set_at INTEGER;
ALTER TABLE sessions ADD COLUMN goal_set_by TEXT;
