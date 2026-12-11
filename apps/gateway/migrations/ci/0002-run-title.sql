-- A run's display_title when it isn't the workflow's name (ci/shape.ts displayTitle): the pull
-- request's title for pull_request, the head commit's subject for push. Null on earlier runs.
ALTER TABLE ci_runs ADD COLUMN title TEXT;
