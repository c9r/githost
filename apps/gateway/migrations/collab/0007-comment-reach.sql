-- Repo aspect "collab" v7: a comment's reach (issues/reach.ts), the commenter's judged choice of how
-- each agent it mentions hears it, as JSON {login: "now"|"send"}; null when it chose nothing.
-- collab-lead allowed this one column on the old class (program repository,
-- projects/collab/notebooks/reach.md).
ALTER TABLE comments ADD COLUMN reach TEXT;
