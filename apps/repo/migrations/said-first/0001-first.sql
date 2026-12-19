-- The issue a status names first, where that's in another repository: JSON, {repoId, repo, number} or
-- {repoId, repo, path}, the name as the agent wrote it. A #12 alone in its words is in that one. NULL
-- where the first is here, as every status kept before this is.
ALTER TABLE said ADD COLUMN first TEXT;
