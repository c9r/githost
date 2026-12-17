-- The ci aspect, version 13: live logs (ci-logs-ops.ts). While a job runs, its runner uploads its log
-- in numbered parts, each at `ci/<repo>/logs/<job id>/parts/<seq>`, and a reader pages through them.
-- The row keeps how many parts there are (one past the highest seq uploaded), which is all a read
-- needs to name the next page's keys, and all ci/drop-parts needs to delete them once the whole log
-- is stored.
ALTER TABLE ci_checks ADD COLUMN log_parts INTEGER NOT NULL DEFAULT 0;
