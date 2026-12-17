-- The refs aspect, version 14: whether a commit is a squash githost made of a pull request's commits
-- (a merge or the merge queue's landing). Its Agent-Session trailers are the squashed commits' and the
-- pull's stored sessions, which provenance shows `via: "squash"` (docs/api/provenance.md). 0: any other.
ALTER TABLE commit_pushes ADD COLUMN squashed INTEGER NOT NULL DEFAULT 0;
