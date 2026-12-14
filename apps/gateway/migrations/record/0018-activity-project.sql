-- Activity rows carry `project`, the deepest project each commit counts toward (crates/engine/src/record.rs
-- activity). A summary computed before has rows without it: marked stale here, its next read arms
-- the compute that fills them (src/repo/record.ts readRecord reads "" and pending meanwhile).
UPDATE record_summary SET gen = -1 WHERE githost = 1;
