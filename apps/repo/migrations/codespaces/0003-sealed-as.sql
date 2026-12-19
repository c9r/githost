-- The codespaces aspect, version 3: a repository's secret restored from a backup (codespaces-export.ts). Its box
-- opens only for the repository it was sealed in (`codespace-secret r<id> <NAME>`), and a restored repository has
-- a new id, so the secret keeps the level its box was sealed for, `r<id>`, which only a site administrator's
-- restore writes: the exported repository's, or the one that repository's own row named. Null: sealed for this level, as every secret set here is. Setting the
-- value again seals it for this level and clears it.
ALTER TABLE codespaces_secrets ADD COLUMN sealed_as TEXT;
