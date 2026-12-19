-- A Project's archived items in its order (position, then id), and only those: GET /items?archived
-- (REST's q=is:archived) pages down this index, as the open items page down items_open, however many
-- items are open.
CREATE INDEX items_archived_order ON items (position, item_id) WHERE archived_at IS NOT NULL;
