-- A Project's insights charts (GitHub's Insights, current charts): each a field across the X axis,
-- optionally a field it's grouped (stacked) by, what's counted (items, or a number field's sum),
-- and a filter. Field ids are this Project's; a chart naming a deleted field falls back as it's read.
CREATE TABLE charts (
  number INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  layout TEXT NOT NULL CHECK (layout IN ('bar', 'column', 'stacked_bar', 'stacked_column', 'line')),
  x_field INTEGER NOT NULL,
  group_field INTEGER,
  sum_field INTEGER,
  filter TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
