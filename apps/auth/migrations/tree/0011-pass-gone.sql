-- A stop no longer passes an agent's children up to its creator (githost#71): suspending keeps
-- them, and only a retirement moves them. The pass's cursor goes.
ALTER TABLE TreeState DROP COLUMN passAfter;
ALTER TABLE TreeState DROP COLUMN passBy;
ALTER TABLE TreeState DROP COLUMN passCause;
