-- Watches aspect v2 (src/watches/store.ts): reordering is quiet. A pending push remembers its
-- ref log entry, so the watch step can tell when the issue index has read that push (its tip for
-- the ref is this entry's or a later one's) and leave out issue files whose change touched only
-- the board's order key.
ALTER TABLE watch_pending ADD COLUMN log_seq INTEGER NOT NULL DEFAULT 0;
