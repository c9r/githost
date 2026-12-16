-- A Project's views (GitHub's ProjectV2View): table, board or roadmap, each with its filter, the
-- fields it shows, its sort and its groupings (JSON of field ids, written only by projects-sql.ts).
-- `slice_by`, `field_sums`, `roadmap` and `columns` are githost's own (GitHub keeps them but its API
-- shows none): the field a view is sliced by, its field sums, a roadmap's date fields, zoom and
-- markers (roadmap-ux), and a board's advisory column limits and hidden columns (projects-ux).
-- A field deleted later is dropped from a view as it's read.
CREATE TABLE views (
  view_id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  layout TEXT NOT NULL CHECK (layout IN ('table', 'board', 'roadmap')),
  filter TEXT,
  visible_fields TEXT NOT NULL DEFAULT '[]',
  sort_by TEXT NOT NULL DEFAULT '[]',
  group_by TEXT NOT NULL DEFAULT '[]',
  vertical_group_by TEXT NOT NULL DEFAULT '[]',
  slice_by INTEGER,
  field_sums TEXT,
  roadmap TEXT,
  columns TEXT,
  position REAL NOT NULL,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX views_position ON views (position, view_id);

-- Every Project has a view, as GitHub's has "View 1", a table of Title, Assignees and Status.
INSERT INTO views (number, name, layout, visible_fields, position, creator, created_at, updated_at)
SELECT 1, 'View 1', 'table',
  (SELECT json_group_array(field_id) FROM (
    SELECT field_id FROM fields WHERE name IN ('Title', 'Assignees', 'Status') ORDER BY position)),
  1, creator, created_at, created_at
FROM project;

-- A board's columns and a table's groups read an option's items by this, one indexed read each.
CREATE INDEX item_values_text ON item_values (field_id, text, item_id);
