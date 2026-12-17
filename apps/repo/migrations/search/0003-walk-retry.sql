-- A commit walk's failures, and when it may try again (plat-git, 2026-12-17): 1 h, then 6 h, then
-- 24 h, whatever pushes come meanwhile. A repository whose log the engine can't page (llvm's 410k
-- commits, its log answering 422 after a whole-pack fill each time) was walked every five minutes,
-- every try a 2 GiB fill that fetches then waited on; a push that only moved the tip would have
-- started another.
ALTER TABLE commit_walk ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE commit_walk ADD COLUMN retry_at INTEGER;
