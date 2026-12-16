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

-- A hook registered before this as `push` refused pushes, which is now `pre-receive`'s to do: it's
-- stored as that, and the sandbox runs it by its place in the file, so it refuses what it did until
-- someone changes the file. One registered as `pushed` reacted to pushes, which `push` does now: it's
-- stored as that, and hears the webhook's body (`after`, not `new`), so one that reads `new` fails in
-- its own run, readably, rather than refusing anything. `"push"` with its closing quote never matches
-- `"pushed"`, so the second step doesn't see the first's results, and the first runs first.
UPDATE push_hook_registration SET hooks = replace(hooks, '"event":"push"', '"event":"pre-receive"');
UPDATE push_hook_registration SET hooks = replace(hooks, '"event":"pushed"', '"event":"push"');

-- 1: the run is about a release that was a draft, which only those who can write here see. So is what
-- the hook said of it.
ALTER TABLE push_hook_runs ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;
