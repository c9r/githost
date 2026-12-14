-- `pushed` reactions' comments on issue files (program project/hooks notebooks/pushed.md): each is
-- a commit, so the transaction that applies a reaction's other effects (push_hook_pushed) queues
-- them here, and Repo.pushedFiles commits them, one commit a branch, deleting the rows it wrote
-- or couldn't write. A retry of the push's job finds what's left. `i`: the comment's place among
-- the hook's effects.
CREATE TABLE push_hook_files (
  seq INTEGER NOT NULL,
  hook TEXT NOT NULL,
  i INTEGER NOT NULL,
  n INTEGER NOT NULL,
  path TEXT NOT NULL,
  ref TEXT NOT NULL,
  body TEXT NOT NULL,
  pusher TEXT NOT NULL,
  push_ref TEXT NOT NULL,
  old TEXT NOT NULL,
  new TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (seq, hook, i)
);
