-- The repositories of a Project's archived items, one entry each in repository order, so which
-- repositories its archive holds is read one entry a repository (a skip down this index), not by
-- grouping every archived item (projects-sql.ts selectArchivedRepos).
CREATE INDEX items_archived_repo ON items (repo_id) WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL;
