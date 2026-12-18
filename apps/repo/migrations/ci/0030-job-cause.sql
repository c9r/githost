-- The ci aspect, version 30: why a job ended, when it ended for a reason of its own rather than its
-- steps' (MECHANISMS.md §7): a name from the one causes table (ci.ts CI_CAUSES until
-- packages/lib/src/causes.ts holds it). Null: its steps decided. The sentence for people is the
-- check run's output.
ALTER TABLE ci_checks ADD COLUMN cause TEXT;
