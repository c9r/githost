-- The pull requests merged into a branch since a moment: who brought the commits a merge carried in
-- that nobody pushed here (a fork's).
CREATE INDEX pulls_merged_into ON pulls (base_ref, merged_at) WHERE merged_at IS NOT NULL;
