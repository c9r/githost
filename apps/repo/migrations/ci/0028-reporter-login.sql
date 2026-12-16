-- Who posted a check run or a status through the API, by login as they posted it: a required check
-- whose rule wants githost's runner is blocked by such a report (required_check_source), and the
-- blocker's hint names whoever reported it. Null for the runner's own jobs, a workflow's token, and
-- rows from before.
ALTER TABLE ci_checks ADD COLUMN reporter_login TEXT;
ALTER TABLE ci_statuses ADD COLUMN reporter_login TEXT;
