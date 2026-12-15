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
