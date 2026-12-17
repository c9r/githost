-- A pull's size (its commits, files and lines) is null until the engine has counted it for its head
-- and base: before this, a count nobody had made read as 0, and nothing ever counted commits.
ALTER TABLE pulls DROP COLUMN commits;
ALTER TABLE pulls DROP COLUMN additions;
ALTER TABLE pulls DROP COLUMN deletions;
ALTER TABLE pulls DROP COLUMN changed_files;
ALTER TABLE pulls ADD COLUMN commits INTEGER;
ALTER TABLE pulls ADD COLUMN additions INTEGER;
ALTER TABLE pulls ADD COLUMN deletions INTEGER;
ALTER TABLE pulls ADD COLUMN changed_files INTEGER;
