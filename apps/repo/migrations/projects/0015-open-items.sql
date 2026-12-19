-- A Project's open items in its order (position, then id), and only those: a view's page in the
-- Project's own order reads down this index a page at a time, and the wake's read of the open items
-- (projects-sql.ts readLiveItems) reads the open ones alone, however large the archive grows.
CREATE INDEX items_open ON items (position, item_id) WHERE archived_at IS NULL;
