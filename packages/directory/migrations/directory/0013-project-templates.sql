-- An organization's template Projects (GitHub's markProjectV2AsTemplate): offered when someone makes
-- a Project there, to start as a copy of one. Written by the Project's object with its other facts.
ALTER TABLE projects ADD COLUMN template INTEGER NOT NULL DEFAULT 0 CHECK (template IN (0, 1));
