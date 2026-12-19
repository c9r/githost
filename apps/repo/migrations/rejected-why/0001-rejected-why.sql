-- Why ingest refused each event it keeps (rejected.why), and later why it stays (the last replay's): so
-- an administrator, or the replay's log, can tell an unreadable event from an authority one without
-- reconstructing it. NULL for an event kept before this. Its own aspect: it only adds to ingest's table.
ALTER TABLE rejected ADD COLUMN why TEXT;
