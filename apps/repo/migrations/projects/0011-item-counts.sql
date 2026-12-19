-- A Project's counts of its items, kept on its row by these triggers: whatever adds, archives,
-- restores or deletes an item changes them in the same statement, so nothing counts every item to
-- know how many there are (projects-sql.ts countItems, countOpenItems). Filled once here.
ALTER TABLE project ADD COLUMN items_all INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project ADD COLUMN items_open INTEGER NOT NULL DEFAULT 0;
UPDATE project SET
  items_all = (SELECT count(*) FROM items),
  items_open = (SELECT count(*) FROM items WHERE archived_at IS NULL);

CREATE TRIGGER items_count_ai AFTER INSERT ON items BEGIN
  UPDATE project SET items_all = items_all + 1, items_open = items_open + (new.archived_at IS NULL);
END;
CREATE TRIGGER items_count_ad AFTER DELETE ON items BEGIN
  UPDATE project SET items_all = items_all - 1, items_open = items_open - (old.archived_at IS NULL);
END;
CREATE TRIGGER items_count_au AFTER UPDATE OF archived_at ON items
  WHEN (old.archived_at IS NULL) IS NOT (new.archived_at IS NULL) BEGIN
  UPDATE project SET items_open = items_open + (new.archived_at IS NULL) - (old.archived_at IS NULL);
END;
