-- The pushhooks aspect, version 5: the agents hooks asked to start (`$.start`), one a run, which the
-- repository counts with no call (a hook starts at most STARTS_PER_HOUR an hour here) and on which
-- auth's answer is recorded once. `key` is `r<repoId>.<run>`, as auth keeps it; `agent` the login the
-- hook's matcher names; `answered` the time auth's answer came, null until then. A day is kept.
CREATE TABLE push_hook_starts (
  key TEXT PRIMARY KEY,
  run INTEGER NOT NULL,
  hook TEXT NOT NULL,
  agent TEXT NOT NULL,
  at INTEGER NOT NULL,
  answered INTEGER
);
CREATE INDEX push_hook_starts_hook ON push_hook_starts (hook, at);
