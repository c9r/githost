-- The tip a commit walk failed at (plat-git, 2026-12-17): no step is tried again until HEAD's
-- branch moves past it. A repository whose log the engine can't page (llvm's 410k commits, its log
-- answering 422 after a whole-pack fill each time) was walked every RETRY_MS, every fill a 2 GiB
-- one that fetches then waited on.
ALTER TABLE commit_walk ADD COLUMN failed_tip TEXT;
