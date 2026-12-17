-- Whether a repository is archived (Repo's settings.archived), from Repo's repo/facts: 1 archived,
-- 0 not. A repository listed before this reads 0 until its next repo/facts (any edit, push or pull
-- request opened or closed sends them).
ALTER TABLE repos ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
