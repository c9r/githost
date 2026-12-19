-- The Projects that add issues and pull requests from here by themselves (GitHub's auto-add
-- workflow). Each is offered one that opens or changes and isn't its item yet; its own filter
-- decides. A waiting row: an offer is queued and not yet taken, so a burst is one offer a Project.
CREATE TABLE auto_add_projects (
  project_id INTEGER PRIMARY KEY
);
CREATE TABLE auto_add_waiting (
  number INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  PRIMARY KEY (number, project_id)
) WITHOUT ROWID;
