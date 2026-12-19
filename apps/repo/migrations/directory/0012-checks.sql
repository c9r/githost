-- Whether each repository's default branch passes its checks, as its Repo last sent it (repo/checks,
-- JSON: default-checks.ts). Null until the first: not known yet, which is not "no checks".
ALTER TABLE repos ADD COLUMN checks TEXT;
-- So each is asked once, by the pass 0011 made: from the start, wherever that pass had got to.
INSERT OR REPLACE INTO archived_backfill (id, after) SELECT 1, 0 WHERE EXISTS (SELECT 1 FROM repos);
