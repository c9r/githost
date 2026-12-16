-- An Inbox keeps what an item is called, never its text: a copy here would outlive an edit that took
-- something out of it, since only the people the edit tells would get the new one.
DROP TABLE involved_fts;
CREATE VIRTUAL TABLE involved_fts USING fts5(title);
INSERT INTO involved_fts (rowid, title) SELECT involved_id, title FROM involved;
ALTER TABLE involved DROP COLUMN body;
ALTER TABLE involved DROP COLUMN cut;
