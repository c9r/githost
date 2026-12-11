-- Threads go 5 months after their last update (docs/RETENTION.md): the alarm's pass reads them
-- oldest first by updated_at, a page at a time.
CREATE INDEX IF NOT EXISTS threads_age ON threads(updated_at);
