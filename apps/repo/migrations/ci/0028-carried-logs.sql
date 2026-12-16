-- The ci aspect, version 28: a job a re-run carries over keeps its log (ci-dispatch-ops.ts
-- insertRerunJobs). Its row names the job whose stored log it shows, `log_of`, and copies that log's
-- size and times, so nothing is copied in the bucket and a read is still one key. Null: its own.
ALTER TABLE ci_checks ADD COLUMN log_of INTEGER;
