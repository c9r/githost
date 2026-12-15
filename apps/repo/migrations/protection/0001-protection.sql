-- Branch protection: one row per protected pattern (normalized: refs/heads/… or refs/…), holding its
-- rule as JSON, or NULL for a pattern protected with the migrated rule (what `PUT /protected` has always
-- meant). The rows are the protected set: the gateway's access_meta.protected list and its protection
-- table, as one. At most MAX_RULES rows.
CREATE TABLE protection (
  pattern TEXT PRIMARY KEY,
  rule TEXT,
  updated_by INTEGER,
  updated_at INTEGER
);
