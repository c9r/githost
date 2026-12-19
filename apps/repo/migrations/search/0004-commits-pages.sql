-- Commit search's full-text pages at 64,000 bytes (MECHANISMS.md rule 1): FTS5 writes a row per
-- page of each segment, so at its default (4,050) a step of 250 commits of 16 KiB messages changed
-- 15,312 rows, and at 64,000 it changes 2,910 (commit-search.test.ts; the probe in the platform
-- notebook). New segments take it; the ones stored merge into them in time. A literal: FTS5 takes
-- an integer only.
INSERT INTO commits_fts (commits_fts, rank) VALUES ('pgsz', 64000);
