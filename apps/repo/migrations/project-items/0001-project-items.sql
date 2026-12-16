-- The Projects each issue or pull request is an item of (ISSUES-DB.md, "The Repo keeps, per issue,
-- the Projects it's an item of"). A Project records its row when it adds the item, in the call that
-- reads the issue (POST /project-items/:n), and drops it when it deletes the item. A row whose
-- Project no longer has the item (a deleted Project) is dropped when a facts message finds it gone.
--
-- `pending` 1: a project-items/facts message for it is queued and not yet taken, so a burst of
-- changes queues one message per Project, which reads the issue as it is when it runs.
CREATE TABLE project_items (
  number INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  pending INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (number, project_id)
) WITHOUT ROWID;
