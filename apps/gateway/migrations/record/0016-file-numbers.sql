-- Issue files have numbers (docs/api/record.md "Numbers for issue files"): each issue file the index
-- holds gets the next number in the repository's one issue and pull request sequence, the first
-- time it's indexed, and keeps it while its path does. Existing files are numbered here, by path,
-- after every number already used.
CREATE TABLE file_numbers (number INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
INSERT INTO file_numbers (number, path)
  SELECT (SELECT COALESCE(MAX(number), 0) FROM issues) + ROW_NUMBER() OVER (ORDER BY path), path
  FROM record_issues WHERE kind = 'issue';
