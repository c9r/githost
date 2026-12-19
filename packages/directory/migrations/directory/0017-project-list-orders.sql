-- An owner's Projects in each order a list pages them by (project-reads.ts listedProjects): updated,
-- created and title, each with the row's id after it (every index ends in it), so a page seeks from the
-- cursor and reads only itself. Without them, each page read and sorted every Project the owner has.
CREATE INDEX projects_owner_updated ON projects (owner_id, updated_at);
CREATE INDEX projects_owner_created ON projects (owner_id, created_at);
CREATE INDEX projects_owner_title ON projects (owner_id, title_lc);
