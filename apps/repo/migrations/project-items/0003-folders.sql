-- The Projects that are a folder's board here (ISSUES-DB.md, "A folder's board is a Project"): the
-- Project keeps the link, and tells the folder's repository when it's made or ended, so the
-- path rule is judged here. A caller limited to some paths writes an issue only where its paths
-- cover the folder of every folder-Project the issue is an item of (project-items-gate.ts).
CREATE TABLE folder_projects (
  project_id INTEGER PRIMARY KEY,
  -- The folder, without slashes at either end: `projects/hooks`.
  path TEXT NOT NULL
);
