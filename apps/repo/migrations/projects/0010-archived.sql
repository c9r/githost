-- The archived items, the latest archived first (projects-sql.ts selectArchived, selectArchivedRepos):
-- the archive's page, its count and its repositories read only the archived rows, however many items
-- the Project holds. Items in its views stay on items_position.
CREATE INDEX items_archived ON items (archived_at DESC, item_id DESC) WHERE archived_at IS NOT NULL;
