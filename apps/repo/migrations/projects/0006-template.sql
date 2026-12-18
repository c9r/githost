-- A template Project (GitHub's markProjectV2AsTemplate): an organization's, offered to start new
-- Projects from as copies. A copy is never one until someone marks it.
ALTER TABLE project ADD COLUMN template INTEGER NOT NULL DEFAULT 0 CHECK (template IN (0, 1));
