-- Each rule's number in this repository (GitHub's ruleset ids): its REST id is the repository's id and
-- this number together (github-shapes' pairId), so it names one ruleset on the whole of githost, as
-- GitHub's do. Numbers go 1, 2, … in the order the patterns were protected, and are never used again:
-- protection_numbers holds the next one, which only grows. Before this a ruleset's id was a hash of
-- its pattern, the same in every repository; nothing stored it.
ALTER TABLE protection ADD COLUMN number INTEGER;
UPDATE protection SET number = (SELECT COUNT(*) FROM protection p WHERE p.rowid <= protection.rowid);
CREATE UNIQUE INDEX protection_number ON protection (number);
CREATE TABLE protection_numbers (next INTEGER NOT NULL);
INSERT INTO protection_numbers SELECT COALESCE(MAX(number), 0) + 1 FROM protection;
