-- The feed's 90-day window (src/events/index-do.ts, retention pass "feed"): `through` is the
-- highest feed seq deleted, so a cursor below it answers 410 (src/events/index-reads.ts). One row;
-- mirrored to DB_INDEX. And closed reviews by age, for the "reviews" pass (closed > 90 days go).
CREATE TABLE IF NOT EXISTS feed_window (id INTEGER PRIMARY KEY CHECK (id = 1), through INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS review_index_closed ON review_index(updated_at) WHERE state IN ('closed', 'merged');
