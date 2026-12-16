-- The last item id given out. An issue's item takes its id before the call that reads the issue and
-- records the membership in its Repo (project-items), so the Repo knows the item; every insert takes
-- its id here, so one added meanwhile can't take the same.
CREATE TABLE item_ids (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  last INTEGER NOT NULL
);
INSERT INTO item_ids (one, last) SELECT 1, coalesce(max(item_id), 0) FROM items;
