-- GitHub's Projects (program projects/design/idb-projects/PROJECTS-V2.md): each Project lives in its
-- own ProjectDomain, `p<id>`, which is the one writer of these rows. An index, never authority: the
-- Project decides who may read or change it. A number is its owner's, from 1, never reused.
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id < 1099511627776),
  owner_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  title_lc TEXT NOT NULL,
  public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1)),
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  -- The folder of a repository the Project is the board of (`<repoId>:<path>`), or null.
  folder TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX projects_owner_number ON projects (owner_id, number);
-- The numbers once used, so a deleted Project's number is never given again.
CREATE TABLE project_numbers (
  owner_id INTEGER PRIMARY KEY,
  last INTEGER NOT NULL
);
-- The repositories a Project is linked to (GitHub's linkProjectV2ToRepository).
CREATE TABLE project_links (
  project_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, project_id)
);
CREATE INDEX project_links_project ON project_links (project_id);
