-- Archived items (GET /archive), listed and counted newest first: only the archived rows are read, not
-- every item in the Project.
CREATE INDEX items_archived ON items (archived_at DESC, item_id DESC) WHERE archived_at IS NOT NULL;
