-- A status removed: its words are gone (text and assuming are emptied), and its place stays, with who
-- removed it and when, so what points at it still points at something.
ALTER TABLE status ADD COLUMN removed_by INTEGER;
ALTER TABLE status ADD COLUMN removed_at INTEGER;
