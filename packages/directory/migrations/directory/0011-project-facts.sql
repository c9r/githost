-- What a list of Projects shows of each without opening it (GitHub's projectsV2 nodes: gh project
-- list's shortDescription, readme and its items' and fields' totalCount), as the Project's object
-- last wrote them: one directory read answers a page whatever its length.
ALTER TABLE projects ADD COLUMN short_description TEXT;
ALTER TABLE projects ADD COLUMN readme TEXT;
-- Its items not archived (GitHub's items totalCount, archivedStates NOT_ARCHIVED), and its fields.
ALTER TABLE projects ADD COLUMN items INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN fields INTEGER NOT NULL DEFAULT 0;
