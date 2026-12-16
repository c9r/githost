-- Sub-issues and issue types, for search's parent-issue: and type:. An entry's parent is its
-- parent's number in the same repository (a sub-issue is in its parent's), and its type the
-- organization's issue type id: the Tenant's own issue_types names it, so a rename is one row.
ALTER TABLE reviews ADD COLUMN parent INTEGER;
ALTER TABLE reviews ADD COLUMN type_id INTEGER;
CREATE INDEX reviews_parent ON reviews (repo_id, parent) WHERE parent IS NOT NULL;
CREATE INDEX reviews_type ON reviews (type_id) WHERE type_id IS NOT NULL;
