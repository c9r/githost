-- The refs aspect, version 8: the ref that carried each commit in (provenance's "pushed to"), set by
-- the write that first recorded the commit. Null where it isn't known: rows from before this, and a
-- commit a push of several refs carried whose ref the push didn't settle (provenance-ops.ts).
ALTER TABLE commit_pushes ADD COLUMN ref TEXT;
