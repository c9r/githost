-- The ci aspect, version 21: a commit's dispatches, so a watch on a commit can tell builds not made
-- yet from a commit that starts none (ci-commit-sql.ts).
CREATE INDEX ci_dispatches_sha ON ci_dispatches (json_extract(body, '$.sha'));
