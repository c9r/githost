-- Each side of an issue's dependencies in the order they're listed, the latest linked first (and the
-- other issue's number, highest first, on a tie): read backwards through these, not sorted after
-- (issues-sql.ts selectDependencies, selectDependencyIssues). The second takes the place of the
-- (blocking, blocked) index, which it covers as a prefix lookup.
CREATE INDEX issue_dependencies_blocked_at ON issue_dependencies (blocked, added_at, blocking);
CREATE INDEX issue_dependencies_blocking_at ON issue_dependencies (blocking, added_at, blocked);
DROP INDEX issue_dependencies_blocking;
