-- The ci aspect, version 24: what each of the default branch's workflows asks to be started by, as
-- ci/learn last read it: JSON, [[event, its types or null], ...]. Which of them start anything here is
-- worked out when it's read (ci-asks.ts), so an event githost learns to fire needs no new push. '[]'
-- for a workflow the default branch doesn't have.
ALTER TABLE ci_workflows ADD COLUMN asks TEXT NOT NULL DEFAULT '[]';
