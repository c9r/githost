-- Each open item's place in each column of each single-select and iteration field: what a board
-- grouped by the field pages down, a column at a time, reading only the page (projects-sql.ts). The
-- value is the option's or iteration's id, '' for an item with none. Derived from items and
-- item_values and kept by these triggers, so whatever writes those keeps this in the same statement.
CREATE TABLE open_values (
  field_id INTEGER NOT NULL,
  value TEXT NOT NULL,
  position REAL NOT NULL,
  item_id INTEGER NOT NULL,
  PRIMARY KEY (field_id, value, position, item_id)
) WITHOUT ROWID;

-- How many open items each column holds.
CREATE TABLE open_value_counts (
  field_id INTEGER NOT NULL,
  value TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (field_id, value)
) WITHOUT ROWID;

-- The fields open_values holds. 'filling': a row may be missing, never wrong, and the items up to
-- `after` are in (fillOpenValues, a page an alarm). 'filled': every open item has its row.
-- 'clearing': the field (of any kind) is deleted, and its rows here and its item_values are going, a
-- page an alarm. `stale_after`, when set: an option or iteration was removed, and the values naming
-- it are going, a page an alarm, up to that rowid of item_values; reads skip them meanwhile.
CREATE TABLE open_fields (
  field_id INTEGER PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('filling', 'filled', 'clearing')),
  after INTEGER NOT NULL DEFAULT 0,
  stale_after INTEGER
);
CREATE INDEX open_fields_pending ON open_fields (field_id)
  WHERE state != 'filled' OR stale_after IS NOT NULL;

INSERT INTO open_fields (field_id, state)
  SELECT field_id, 'filling' FROM fields WHERE data_type IN ('SINGLE_SELECT', 'ITERATION');

CREATE TRIGGER open_fields_ai AFTER INSERT ON fields
  WHEN new.data_type IN ('SINGLE_SELECT', 'ITERATION') BEGIN
  INSERT INTO open_fields (field_id, state) VALUES (new.field_id, 'filling');
END;
CREATE TRIGGER open_fields_ad AFTER DELETE ON fields BEGIN
  INSERT INTO open_fields (field_id, state, stale_after) VALUES (old.field_id, 'clearing', 0)
    ON CONFLICT (field_id) DO UPDATE SET state = 'clearing', stale_after = 0;
END;

CREATE TRIGGER open_value_counts_ai AFTER INSERT ON open_values BEGIN
  INSERT INTO open_value_counts (field_id, value, n) VALUES (new.field_id, new.value, 1)
    ON CONFLICT (field_id, value) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER open_value_counts_ad AFTER DELETE ON open_values BEGIN
  UPDATE open_value_counts SET n = n - 1 WHERE field_id = old.field_id AND value = old.value;
END;
CREATE TRIGGER open_value_counts_au AFTER UPDATE OF value ON open_values
  WHEN old.value != new.value BEGIN
  UPDATE open_value_counts SET n = n - 1 WHERE field_id = old.field_id AND value = old.value;
  INSERT INTO open_value_counts (field_id, value, n) VALUES (new.field_id, new.value, 1)
    ON CONFLICT (field_id, value) DO UPDATE SET n = n + 1;
END;

-- An item comes, goes, is archived, is restored or moves. Each row is found by its whole key, from the
-- item's old place and its values, so no index by item is kept.
CREATE TRIGGER open_values_item_ai AFTER INSERT ON items WHEN new.archived_at IS NULL BEGIN
  INSERT INTO open_values (field_id, value, position, item_id)
    SELECT f.field_id, coalesce(v.text, ''), new.position, new.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = new.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing';
END;
CREATE TRIGGER open_values_item_ad AFTER DELETE ON items WHEN old.archived_at IS NULL BEGIN
  DELETE FROM open_values WHERE (field_id, value, position, item_id) IN (
    SELECT f.field_id, coalesce(v.text, ''), old.position, old.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = old.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing');
END;
CREATE TRIGGER open_values_item_archived AFTER UPDATE OF archived_at ON items
  WHEN old.archived_at IS NULL AND new.archived_at IS NOT NULL BEGIN
  DELETE FROM open_values WHERE (field_id, value, position, item_id) IN (
    SELECT f.field_id, coalesce(v.text, ''), old.position, old.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = old.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing');
END;
CREATE TRIGGER open_values_item_restored AFTER UPDATE OF archived_at ON items
  WHEN old.archived_at IS NOT NULL AND new.archived_at IS NULL BEGIN
  INSERT INTO open_values (field_id, value, position, item_id)
    SELECT f.field_id, coalesce(v.text, ''), new.position, new.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = new.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing';
END;
CREATE TRIGGER open_values_item_moved AFTER UPDATE OF position ON items
  WHEN new.archived_at IS NULL AND old.archived_at IS NULL AND old.position != new.position BEGIN
  UPDATE open_values SET position = new.position WHERE (field_id, value, position, item_id) IN (
    SELECT f.field_id, coalesce(v.text, ''), old.position, old.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = old.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing');
END;

-- A value set, changed or cleared: the item changes column. An archived item, one just deleted, a field
-- of another kind, or a row not filled yet has no row here, so nothing changes; the fill reads the
-- value as it then stands.
CREATE TRIGGER open_values_value_ai AFTER INSERT ON item_values
  WHEN new.kind IN ('option', 'iteration') BEGIN
  UPDATE open_values SET value = new.text
    WHERE field_id = new.field_id AND value = '' AND item_id = new.item_id
      AND position = (SELECT position FROM items WHERE item_id = new.item_id);
END;
CREATE TRIGGER open_values_value_au AFTER UPDATE OF text ON item_values
  WHEN new.kind IN ('option', 'iteration') AND old.text != new.text BEGIN
  UPDATE open_values SET value = new.text
    WHERE field_id = new.field_id AND value = old.text AND item_id = new.item_id
      AND position = (SELECT position FROM items WHERE item_id = new.item_id);
END;
CREATE TRIGGER open_values_value_ad AFTER DELETE ON item_values
  WHEN old.kind IN ('option', 'iteration') BEGIN
  UPDATE open_values SET value = ''
    WHERE field_id = old.field_id AND value = old.text AND item_id = old.item_id
      AND position = (SELECT position FROM items WHERE item_id = old.item_id);
END;
