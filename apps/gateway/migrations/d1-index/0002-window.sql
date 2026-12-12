-- The feed's 90-day window, mirrored from the Index DO (migrations/index/0002-window.sql): a
-- cursor below `through` answers 410.
CREATE TABLE IF NOT EXISTS feed_window (id INTEGER PRIMARY KEY CHECK (id = 1), through INTEGER NOT NULL, at INTEGER NOT NULL);
