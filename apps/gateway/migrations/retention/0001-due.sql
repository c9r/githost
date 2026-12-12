-- When each retention pass is next due (src/retention.ts, docs/RETENTION.md): scheduling state
-- for the alarm, one row per pass that has rows still to expire. Not exported: losing it costs
-- one early pass, which finds nothing due and records the time again.
CREATE TABLE IF NOT EXISTS _retention (pass TEXT PRIMARY KEY, due INTEGER NOT NULL);
