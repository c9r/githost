-- The job-cause aspect: why a job ended, when it ended for a reason of its own rather than its steps'
-- (MECHANISMS.md §7), kept on ci's row of it: a name from the one causes table (ci.ts CI_CAUSES until
-- packages/lib/src/causes.ts holds it). Null: its steps decided. The sentence for people is the
-- check run's output.
ALTER TABLE ci_checks ADD COLUMN cause TEXT;
