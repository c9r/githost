-- What each hook has done about one thing that can set it off many times (a commit's builds are an
-- event for each job and check): its comments and notices, and those that were commits, so the
-- limits on them hold over all of it. `cause`: what that is, `build:<commit>`, or the one event. A
-- week is kept.
CREATE TABLE push_hook_spent (
  cause TEXT NOT NULL,
  hook TEXT NOT NULL,
  effects INTEGER NOT NULL,
  commits INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (cause, hook)
);

-- A file registered before this refuses pushes on `push`, which is now the webhook's event and refuses
-- nothing. Named `pushed`, an event there no longer is, it's refused by name (pushhooks-check.ts) until
-- someone changes the file, rather than going quiet.
UPDATE push_hook_registration SET hooks = replace(hooks, '"event":"push"', '"event":"pushed"');

-- 1: the run is about a release that was a draft, which only those who can write here see. So is what
-- the hook said of it.
ALTER TABLE push_hook_runs ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;
