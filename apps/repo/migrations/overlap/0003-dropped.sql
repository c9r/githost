-- The overlap aspect, version 3, its last: the path index of active work gave way to the overlaps
-- aspect's one row per open branch (migrations/overlaps), which a push's line, commit_files, the
-- `overlaps` tool and its REST route, a hook's e.work, the `overlaps` check and the AGENTS.md watch
-- all read. The aspect keeps its list (src/retired-migrations.ts) so an object, or an export, that
-- recorded overlap/1 is still this githost's, and a new object makes and drops them in one start.
-- Its queued steps go with it: nothing receives overlap/* any more. (overlaps/* is another aspect's.)
DELETE FROM actor_queue WHERE type LIKE 'overlap/%';
DROP TABLE IF EXISTS overlap_marks;
DROP TABLE IF EXISTS overlap_seen;
DROP TABLE IF EXISTS overlap_measured;
DROP TABLE IF EXISTS overlap_pending;
DROP TABLE IF EXISTS branch_paths;
