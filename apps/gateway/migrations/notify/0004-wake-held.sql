-- Inbox aspect "notify" v4 (src/events/wake.ts): what settled while a take was recent, held for a
-- re-check at took_at + WAKE_AFTER_MS, so a line that lands as a session goes quiet still wakes it.
ALTER TABLE wake ADD COLUMN held TEXT;
